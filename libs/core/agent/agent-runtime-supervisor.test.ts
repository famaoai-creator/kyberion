import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import { pathResolver } from '../path-resolver.js';
import { safeMkdir, safeReaddir, safeRmSync, safeWriteFile } from '../secure-io.js';

const mocks = vi.hoisted(() => {
  const ensureMissionTeamRuntime = vi.fn();
  const spawnManagedProcess = vi.fn();

  return {
    ensureMissionTeamRuntime,
    spawnManagedProcess,
  };
});

vi.mock('../mission/mission-team-orchestrator.js', () => ({
  ensureMissionTeamRuntime: mocks.ensureMissionTeamRuntime,
}));

vi.mock('../tool/managed-process.js', () => ({
  spawnManagedProcess: mocks.spawnManagedProcess,
}));

describe('agent-runtime-supervisor', () => {
  beforeEach(async () => {
    // No vi.resetModules(): the module under test and the secure-io / tier-guard /
    // authority stack under it are imported once per file (the first `await
    // import`; later ones hit the module cache). Re-importing that stack per test
    // repeated its module initialisation every test (operations-hygiene-runbook §5).
    // Per-test state is the mocks; request artifacts use unique ids.
    vi.clearAllMocks();
    process.env.MISSION_ROLE = 'mission_controller';
  });

  it('writes a prewarm request artifact', async () => {
    const {
      enqueueMissionTeamPrewarmRequest,
      getAgentRuntimeEnsureRequestPath,
      loadMissionTeamPrewarmRequest,
    } = await import('./agent-runtime-supervisor.js');

    const request = enqueueMissionTeamPrewarmRequest({
      missionId: 'MSN-PREWARM',
      teamRoles: ['planner'],
      requestedBy: 'test',
      scope: { scope_kind: 'mission', tier: 'public', mission_id: 'MSN-PREWARM' },
      reason: 'unit test',
    });

    const reloaded = loadMissionTeamPrewarmRequest(
      getAgentRuntimeEnsureRequestPath(request.request_id)
    );
    expect(reloaded.mission_id).toBe('MSN-PREWARM');
    expect(reloaded.scope).toEqual({
      scope_kind: 'mission',
      tier: 'public',
      mission_id: 'MSN-PREWARM',
    });
    expect(reloaded.team_roles).toEqual(['planner']);
    expect(reloaded.requested_by).toBe('test');
  });

  it('rejects an invalid prewarm request before queueing it', async () => {
    const { enqueueMissionTeamPrewarmRequest } = await import('./agent-runtime-supervisor.js');
    const requestDir = pathResolver.shared('coordination/agent-runtime/requests');
    safeMkdir(requestDir, { recursive: true });
    const before = safeReaddir(requestDir);

    expect(() =>
      enqueueMissionTeamPrewarmRequest({
        missionId: 'MSN-PREWARM',
        teamRoles: [''],
        requestedBy: 'test',
        scope: { scope_kind: 'mission', tier: 'public', mission_id: 'MSN-PREWARM' },
      })
    ).toThrow(/Invalid catalog agent-runtime-ensure-request/);
    expect(safeReaddir(requestDir)).toEqual(before);
  });

  it('rejects request artifacts outside the supervisor request queue', async () => {
    const { loadMissionTeamPrewarmRequest } = await import('./agent-runtime-supervisor.js');
    const outsidePath = pathResolver.shared('coordination/agent-runtime/other/request.json');
    expect(() => loadMissionTeamPrewarmRequest(outsidePath)).toThrow('[AGENT_RUNTIME_QUEUE_SCOPE]');
  });

  it('rejects malformed persisted requests before runtime orchestration', async () => {
    const { getAgentRuntimeEnsureRequestPath, loadMissionTeamPrewarmRequest } =
      await import('./agent-runtime-supervisor.js');
    const requestPath = getAgentRuntimeEnsureRequestPath(`AR-MALFORMED-${process.pid}`);
    safeWriteFile(
      requestPath,
      JSON.stringify({
        request_id: path.basename(requestPath, '.json'),
        mission_id: 'MSN-PREWARM',
        scope: { scope_kind: 'mission', tier: 'public', mission_id: 'MSN-PREWARM' },
        team_roles: ['planner', 42],
        requested_by: 'test',
        created_at: '2026-09-03T00:00:00.000Z',
      })
    );
    try {
      expect(() => loadMissionTeamPrewarmRequest(requestPath)).toThrow(
        /Invalid catalog agent-runtime-ensure-request/
      );
    } finally {
      safeRmSync(requestPath, { force: true });
    }
  });

  it('rejects unknown persisted scope fields at the catalog boundary', async () => {
    const { getAgentRuntimeEnsureRequestPath, loadMissionTeamPrewarmRequest } =
      await import('./agent-runtime-supervisor.js');
    const requestPath = getAgentRuntimeEnsureRequestPath(`AR-SCOPE-${process.pid}`);
    safeWriteFile(
      requestPath,
      JSON.stringify({
        request_id: path.basename(requestPath, '.json'),
        mission_id: 'MSN-PREWARM',
        scope: {
          scope_kind: 'mission',
          tier: 'public',
          mission_id: 'MSN-PREWARM',
          tenant: 'unexpected',
        },
        requested_by: 'test',
        created_at: '2026-09-03T00:00:00.000Z',
      })
    );
    try {
      expect(() => loadMissionTeamPrewarmRequest(requestPath)).toThrow(
        /Invalid catalog agent-runtime-ensure-request/
      );
    } finally {
      safeRmSync(requestPath, { force: true });
    }
  });

  it('rejects a request path that is a directory', async () => {
    const { getAgentRuntimeEnsureRequestPath, loadMissionTeamPrewarmRequest } =
      await import('./agent-runtime-supervisor.js');
    const requestPath = getAgentRuntimeEnsureRequestPath(`AR-DIRECTORY-${process.pid}`);
    safeMkdir(requestPath, { recursive: true });
    try {
      expect(() => loadMissionTeamPrewarmRequest(requestPath)).toThrow(
        '[AGENT_RUNTIME_REQUEST] request must be a regular file'
      );
    } finally {
      safeRmSync(requestPath, { recursive: true, force: true });
    }
  });

  it('processes a queued request and writes a result artifact', async () => {
    mocks.ensureMissionTeamRuntime.mockResolvedValue({
      mission_id: 'MSN-PREWARM',
      assignments: [
        {
          team_role: 'planner',
          required: true,
          status: 'assigned',
          agent_id: 'nerve-agent',
          authority_role: null,
          delegation_contract: null,
          provider: 'stub',
          modelId: null,
          required_capabilities: [],
          notes: '',
          runtime_status: 'spawned',
          requested_selection: {
            mode: 'fixed',
            agent_id: 'nerve-agent',
            provider: 'codex',
            model_id: 'codex',
            execution_route: 'agent_runtime',
          },
          selection_resolution: { source: 'requested', reason: 'Explicit governed runtime route' },
        },
      ],
    });

    const {
      enqueueMissionTeamPrewarmRequest,
      processMissionTeamPrewarmRequest,
      getAgentRuntimeEnsureResultPath,
    } = await import('./agent-runtime-supervisor.js');
    const { safeExistsSync, safeReadFile } = await import('../secure-io.js');

    const request = enqueueMissionTeamPrewarmRequest({
      missionId: 'MSN-PREWARM',
      teamRoles: ['planner'],
      requestedBy: 'test',
      scope: { scope_kind: 'mission', tier: 'public', mission_id: 'MSN-PREWARM' },
    });
    const requestPath = (
      await import('./agent-runtime-supervisor.js')
    ).getAgentRuntimeEnsureRequestPath(request.request_id);
    const result = await processMissionTeamPrewarmRequest(requestPath);

    expect(mocks.ensureMissionTeamRuntime).toHaveBeenCalledWith({
      missionId: 'MSN-PREWARM',
      teamRoles: ['planner'],
      scope: { scope_kind: 'mission', tier: 'public', mission_id: 'MSN-PREWARM' },
      runtimeOwnerId: expect.stringMatching(/^agent-runtime-supervisor:/),
      runtimeOwnerType: 'agent-runtime-supervisor',
    });
    expect(result.runtime_plan.assignments).toHaveLength(1);

    const resultPath = getAgentRuntimeEnsureResultPath(request.request_id);
    expect(safeExistsSync(resultPath)).toBe(true);
    const stored = JSON.parse(safeReadFile(resultPath, { encoding: 'utf8' }) as string);
    expect(stored.request_id).toBe(request.request_id);
    expect(stored.runtime_plan.assignments[0].requested_selection.execution_route).toBe(
      'agent_runtime'
    );
  });

  it.each(['provider boot failed', 'invalid runtime assignment'])(
    'publishes terminal prewarm failure without waiting for the polling deadline: %s',
    async (reason) => {
      const { safeReadFile } = await import('../secure-io.js');
      const api = await import('./agent-runtime-supervisor.js');
      const request = api.enqueueMissionTeamPrewarmRequest({
        missionId: 'MSN-PREWARM',
        requestedBy: 'test',
        scope: { scope_kind: 'mission', tier: 'public', mission_id: 'MSN-PREWARM' },
      });
      if (reason === 'provider boot failed')
        mocks.ensureMissionTeamRuntime.mockRejectedValueOnce(new Error(reason));
      else
        mocks.ensureMissionTeamRuntime.mockResolvedValueOnce({
          mission_id: 'MSN-PREWARM',
          assignments: [{ unexpected: true }],
        });
      await expect(
        api.processMissionTeamPrewarmRequest(
          api.getAgentRuntimeEnsureRequestPath(request.request_id)
        )
      ).rejects.toThrow();
      const artifact = JSON.parse(
        String(
          safeReadFile(api.getAgentRuntimeEnsureResultPath(request.request_id), {
            encoding: 'utf8',
          })
        )
      );
      expect(artifact).toMatchObject({
        request_id: request.request_id,
        status: 'failed',
        error: expect.any(String),
      });
      expect(artifact.runtime_plan).toBeUndefined();
      await expect(
        api.waitForMissionTeamPrewarmResult(request.request_id, 60_000, 30_000)
      ).rejects.toThrow('AGENT_RUNTIME_PREWARM_FAILED');
    }
  );

  it('rejects result artifacts with unknown fields', async () => {
    const { getAgentRuntimeEnsureResultPath, loadMissionTeamPrewarmResultAtPath } =
      await import('./agent-runtime-supervisor.js');
    const { safeRmSync, safeWriteFile } = await import('../secure-io.js');
    const resultPath = getAgentRuntimeEnsureResultPath(`AR-RESULT-${process.pid}`);
    safeWriteFile(
      resultPath,
      JSON.stringify({
        request_id: 'AR-OTHER',
        mission_id: 'MSN-PREWARM',
        scope: { scope_kind: 'mission', tier: 'public', mission_id: 'MSN-PREWARM' },
        requested_by: 'test',
        created_at: '2026-09-03T00:00:00.000Z',
        completed_at: '2026-09-03T00:00:01.000Z',
        runtime_plan: { mission_id: 'MSN-PREWARM', assignments: [] },
        unexpected: true,
      })
    );
    try {
      expect(() => loadMissionTeamPrewarmResultAtPath(resultPath, 'AR-RESULT-123')).toThrow(
        'Invalid catalog agent-runtime-ensure-result'
      );
    } finally {
      safeRmSync(resultPath, { force: true });
    }
  });

  it('rejects a result whose request id does not match the result filename', async () => {
    const { getAgentRuntimeEnsureResultPath, loadMissionTeamPrewarmResultAtPath } =
      await import('./agent-runtime-supervisor.js');
    const { safeRmSync, safeWriteFile } = await import('../secure-io.js');
    const resultPath = getAgentRuntimeEnsureResultPath(`AR-RESULT-BINDING-${process.pid}`);
    safeWriteFile(
      resultPath,
      JSON.stringify({
        request_id: 'AR-OTHER',
        mission_id: 'MSN-PREWARM',
        scope: { scope_kind: 'mission', tier: 'public', mission_id: 'MSN-PREWARM' },
        requested_by: 'test',
        created_at: '2026-09-03T00:00:00.000Z',
        completed_at: '2026-09-03T00:00:01.000Z',
        runtime_plan: { mission_id: 'MSN-PREWARM', assignments: [] },
      })
    );
    try {
      expect(() => loadMissionTeamPrewarmResultAtPath(resultPath, 'AR-RESULT-BINDING-123')).toThrow(
        '[AGENT_RUNTIME_RESULT_SCOPE_MISMATCH]'
      );
    } finally {
      safeRmSync(resultPath, { force: true });
    }
  });

  it('rejects a result whose runtime plan crosses the mission binding', async () => {
    const { getAgentRuntimeEnsureResultPath, loadMissionTeamPrewarmResultAtPath } =
      await import('./agent-runtime-supervisor.js');
    const { safeRmSync, safeWriteFile } = await import('../secure-io.js');
    const requestId = `AR-RESULT-SCOPE-${process.pid}`;
    const resultPath = getAgentRuntimeEnsureResultPath(requestId);
    safeWriteFile(
      resultPath,
      JSON.stringify({
        request_id: requestId,
        mission_id: 'MSN-PREWARM',
        scope: { scope_kind: 'mission', tier: 'public', mission_id: 'MSN-PREWARM' },
        requested_by: 'test',
        created_at: '2026-09-03T00:00:00.000Z',
        completed_at: '2026-09-03T00:00:01.000Z',
        runtime_plan: { mission_id: 'MSN-OTHER', assignments: [] },
      })
    );
    try {
      expect(() => loadMissionTeamPrewarmResultAtPath(resultPath, requestId)).toThrow(
        '[AGENT_RUNTIME_RESULT_SCOPE_MISMATCH]'
      );
    } finally {
      safeRmSync(resultPath, { force: true });
    }
  });

  it('starts a detached supervisor process for a queued request', async () => {
    const { enqueueMissionTeamPrewarmRequest, startAgentRuntimeSupervisorForRequest } =
      await import('./agent-runtime-supervisor.js');

    const request = enqueueMissionTeamPrewarmRequest({
      missionId: 'MSN-PREWARM',
      requestedBy: 'test',
      scope: { scope_kind: 'mission', tier: 'public', mission_id: 'MSN-PREWARM' },
    });
    startAgentRuntimeSupervisorForRequest(request);

    expect(mocks.spawnManagedProcess).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceId: expect.stringContaining(request.request_id),
        command: 'node',
        args: [
          'dist/scripts/run_agent_runtime_supervisor.js',
          '--request',
          expect.stringContaining(`${request.request_id}.json`),
        ],
      })
    );
  });

  it.each([{ tier: 'confidential' as const, tenant_slug: 'tenant-b' }, { task_id: 'task-b' }])(
    'refuses a prompt whose scope differs from the held runtime: %j',
    async (override) => {
      const { askAgentRuntime } = await import('./agent-runtime-supervisor.js');
      const { agentLifecycle } = await import('./agent-lifecycle.js');
      const scope = {
        scope_kind: 'task' as const,
        tier: 'public' as const,
        mission_id: 'MSN-ASK-BINDING',
        task_id: 'task-a',
      };
      const record: import('./agent-registry.js').AgentRecord = {
        agentId: 'ask-binding-fixture',
        provider: 'stub',
        modelId: 'fixture',
        status: 'ready',
        capabilities: [],
        trustScore: 1,
        sessionId: null,
        threadId: 'fixture',
        spawnedAt: 1,
        lastActivity: 1,
        missionId: scope.mission_id,
        scope,
      };
      const ask = vi.fn(async () => 'must not run');
      const getHandle = vi.spyOn(agentLifecycle, 'getHandle').mockReturnValue({
        agentId: record.agentId,
        ask,
        shutdown: vi.fn(),
        getRecord: () => record,
      });
      try {
        await expect(
          askAgentRuntime(record.agentId, 'Other task prompt', 'fixture', {
            missionId: scope.mission_id,
            scope: { ...scope, ...override },
          })
        ).rejects.toThrow('RUNTIME_SCOPE_MISMATCH');
        expect(ask).not.toHaveBeenCalled();
      } finally {
        getHandle.mockRestore();
      }
    }
  );

  it('does not treat an unbound public runtime as authority for a scoped prompt', async () => {
    const { askAgentRuntime } = await import('./agent-runtime-supervisor.js');
    const { agentLifecycle } = await import('./agent-lifecycle.js');
    const record: import('./agent-registry.js').AgentRecord = {
      agentId: 'unbound-ask-fixture',
      provider: 'stub',
      modelId: 'fixture',
      status: 'ready',
      capabilities: [],
      trustScore: 1,
      sessionId: null,
      threadId: 'fixture',
      spawnedAt: 1,
      lastActivity: 1,
      scope: { scope_kind: 'system', tier: 'public' },
    };
    const ask = vi.fn(async () => 'must not run');
    const getHandle = vi.spyOn(agentLifecycle, 'getHandle').mockReturnValue({
      agentId: record.agentId,
      ask,
      shutdown: vi.fn(),
      getRecord: () => record,
    });
    try {
      await expect(
        askAgentRuntime(record.agentId, 'Scoped prompt', 'fixture', {
          scope: { tier: 'public', mission_id: 'MSN-UNBOUND-ASK', task_id: 'task-b' },
        })
      ).rejects.toThrow('RUNTIME_SCOPE_MISMATCH');
      expect(ask).not.toHaveBeenCalled();
    } finally {
      getHandle.mockRestore();
    }
  });

  it('makes a scoped physical ask visible to model-routing statistics using provider evidence', async () => {
    const { askAgentRuntime } = await import('./agent-runtime-supervisor.js');
    const { agentLifecycle } = await import('./agent-lifecycle.js');
    const { reportDelegationResultMetadata } =
      await import('../workforce/delegation-execution-tracker.js');
    const { buildTaskRoutingSamples } = await import('../daemon/report-ops.js');
    const events = await import('./agent-runtime-events.js');
    const scope = {
      scope_kind: 'mission' as const,
      tier: 'public' as const,
      mission_id: 'MSN-ROUTING-FIXTURE',
    };
    const record: import('./agent-registry.js').AgentRecord = {
      agentId: 'routing-worker',
      provider: 'fixture',
      modelId: 'configured',
      status: 'ready',
      capabilities: [],
      trustScore: 1,
      sessionId: null,
      threadId: 'fixture',
      spawnedAt: 1,
      lastActivity: 1,
      missionId: scope.mission_id,
      scope,
    };
    const spy = vi.spyOn(events, 'appendSupervisorEvent').mockImplementation(() => {});
    const handle = vi.spyOn(agentLifecycle, 'getHandle').mockReturnValue({
      agentId: record.agentId,
      ask: async () => {
        reportDelegationResultMetadata({
          served_model: 'fixture:actual',
          usage: { input_tokens: 0, output_tokens: 0 },
        });
        return '';
      },
      shutdown: vi.fn(),
      getRecord: () => record,
    });
    try {
      await askAgentRuntime(record.agentId, '', 'fixture', {
        missionId: scope.mission_id,
        scope,
        taskId: 'work-1',
        teamRole: 'reviewer',
        correlationId: 'correlation-1',
        taskModelHint: {
          model_id: 'fixture:planned',
          tier: 'large',
          effort: 'high',
          route_reason: 'mission-local details',
        },
      });
      const emitted = spy.mock.calls.map(([event]) => event);
      expect(emitted[0].routing_attempt_id).toEqual(expect.any(String));
      expect(emitted[1].routing_attempt_id).toBe(emitted[0].routing_attempt_id);
      expect(emitted[1].task_model_hint).not.toHaveProperty('route_reason');
      expect(buildTaskRoutingSamples([], emitted)).toEqual([
        expect.objectContaining({
          mission_id: scope.mission_id,
          task_id: 'work-1',
          team_role: 'reviewer',
          planned_model_id: 'fixture:planned',
          actual_model_id: 'fixture:actual',
          configured_model_id: 'configured',
          total_tokens: 0,
        }),
      ]);
    } finally {
      spy.mockRestore();
      handle.mockRestore();
    }
  });

  it('retains the stopped runtime generation and mission after shutdown removes the record', async () => {
    const { stopAgentRuntime } = await import('./agent-runtime-supervisor.js');
    const { agentLifecycle } = await import('./agent-lifecycle.js');
    const events = await import('./agent-runtime-events.js');
    const record: import('./agent-registry.js').AgentRecord = {
      agentId: 'selection-stop-fixture',
      provider: 'stub',
      modelId: 'fixture-model',
      status: 'ready',
      capabilities: [],
      trustScore: 1,
      sessionId: null,
      threadId: 'fixture',
      spawnedAt: 1760000000001,
      lastActivity: 1760000000001,
      missionId: 'MSN-SELECTION-STOP',
      scope: { scope_kind: 'mission', tier: 'public', mission_id: 'MSN-SELECTION-STOP' },
    };
    let current: typeof record | undefined = record;
    const handle = {
      agentId: record.agentId,
      ask: vi.fn(),
      shutdown: vi.fn(),
      getRecord: () => current,
    };
    const getHandle = vi.spyOn(agentLifecycle, 'getHandle').mockReturnValue(handle);
    const shutdown = vi.spyOn(agentLifecycle, 'shutdown').mockImplementation(async () => {
      current = undefined;
    });
    const append = vi.spyOn(events, 'appendSupervisorEvent').mockImplementation(() => {});
    try {
      await stopAgentRuntime(record.agentId, 'fixture');
      expect(current).toBeUndefined();
      expect(append).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          decision: 'agent_runtime_stop_requested',
          runtime_generation: record.spawnedAt,
          scope: record.scope,
        })
      );
      expect(append).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          decision: 'agent_runtime_stopped',
          runtime_generation: record.spawnedAt,
          scope: record.scope,
        })
      );
    } finally {
      getHandle.mockRestore();
      shutdown.mockRestore();
      append.mockRestore();
    }
  });

  it('never invents stop-generation proof for an unknown runtime', async () => {
    const { stopAgentRuntime } = await import('./agent-runtime-supervisor.js');
    const { agentLifecycle } = await import('./agent-lifecycle.js');
    const events = await import('./agent-runtime-events.js');
    const getHandle = vi.spyOn(agentLifecycle, 'getHandle').mockReturnValue(undefined);
    const shutdown = vi.spyOn(agentLifecycle, 'shutdown').mockResolvedValue(undefined);
    const append = vi.spyOn(events, 'appendSupervisorEvent').mockImplementation(() => {});
    try {
      await stopAgentRuntime('unknown-selection-fixture', 'fixture');
      expect(append).toHaveBeenCalledTimes(2);
      expect(append.mock.calls[1][0]).not.toHaveProperty('runtime_generation');
    } finally {
      getHandle.mockRestore();
      shutdown.mockRestore();
      append.mockRestore();
    }
  });

  it('estimates usage when a provider exposes an empty placeholder usage object', async () => {
    const { resolveRuntimeTokenUsage } = await import('./agent-runtime-supervisor.js');
    expect(
      resolveRuntimeTokenUsage({
        reportedInputTokens: 0,
        reportedOutputTokens: 0,
        promptChars: 40,
        responseChars: 20,
      })
    ).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      usageEstimated: true,
      usageStatus: 'estimated',
    });
  });

  it('preserves non-zero provider usage as actual usage', async () => {
    const { resolveRuntimeTokenUsage } = await import('./agent-runtime-supervisor.js');
    expect(
      resolveRuntimeTokenUsage({
        reportedInputTokens: 14,
        reportedOutputTokens: 6,
        promptChars: 40,
        responseChars: 20,
      })
    ).toEqual({
      inputTokens: 14,
      outputTokens: 6,
      usageEstimated: false,
      usageStatus: 'actual',
    });
  });
});
