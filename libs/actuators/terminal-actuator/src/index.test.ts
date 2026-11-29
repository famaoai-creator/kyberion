import { describe, expect, it, vi, beforeEach } from 'vitest';

const ptyState = {
  sessions: new Map<string, any>(),
};

const mocks = vi.hoisted(() => ({
  retry: vi.fn(async (fn: any) => fn()),
  classifyError: vi.fn(() => ({ category: 'timeout' })),
  executeLlmDecideOp: vi.fn(async ({ params }: any) => {
    const exportAs = params.export_as || 'llm_decision';
    return { [exportAs]: { decision: 'retry' }, [`${exportAs}_degraded`]: null };
  }),
  ensureDefaultOpPreflight: vi.fn(),
  runOpPreflight: vi.fn(async ({ params }: any) => ({
    decision: 'allow',
    input: params,
    listener_ids: [],
    guard_ids: [],
  })),
}));

// Mirror the terminal helper's canonical imports. The previous barrel mock
// left the real PTY and retry implementations active after the import split.
vi.mock('@agent/core/core', () => ({
  logger: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));
vi.mock('@agent/core/semantic-decide', () => ({
  executeLlmDecideOp: mocks.executeLlmDecideOp,
}));
vi.mock('@agent/core/shell/pty-engine', () => ({
  ptyEngine: {
    spawn: vi.fn((shell: string, args: string[], cwd?: string) => {
      const id = `pty-${ptyState.sessions.size + 1}`;
      ptyState.sessions.set(id, {
        id,
        status: 'running',
        exitCode: undefined,
        adapter: { pid: 4321 },
        shell,
        args,
        cwd,
      });
      return id;
    }),
    poll: vi.fn((sessionId: string) => ({
      output: `output:${sessionId}`,
      nextOffset: 0,
      total: 0,
    })),
    get: vi.fn((sessionId: string) => ptyState.sessions.get(sessionId)),
    write: vi.fn(() => true),
    resize: vi.fn(() => true),
    kill: vi.fn((sessionId: string) => {
      ptyState.sessions.delete(sessionId);
      return true;
    }),
    list: vi.fn(() => Array.from(ptyState.sessions.keys())),
    popMessages: vi.fn(() => []),
  },
}));
vi.mock('@agent/core/shell/terminal-keys', () => ({
  encodeTerminalInput: vi.fn((keys: string[]) => keys.join('+')),
}));
vi.mock('@agent/core/secure-io', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agent/core/secure-io')>()),
  assertSafeRepositoryPath: vi.fn((candidate: string) => {
    if (!candidate.startsWith('/tmp/terminal-actuator-test/')) {
      throw new Error('[RESOURCE_PATH_SCOPE] test path is outside the repository root');
    }
    return candidate;
  }),
}));
vi.mock('@agent/core/virtual/computer-surface', () => ({ emitComputerSurfacePatch: vi.fn() }));
vi.mock('@agent/core/platform-command-adapters', () => ({
  resolveShellAdapter: vi.fn(() => ({ shell: '/bin/bash', args: ['-lc'] })),
}));
vi.mock('@agent/core/path-resolver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agent/core/path-resolver')>();
  return {
    ...actual,
    rootDir: vi.fn(() => '/tmp/terminal-actuator-test'),
    resolve: vi.fn((value: string) => value),
    rootResolve: vi.fn((value: string) => value),
    knowledge: vi.fn((value: string) => `/tmp/terminal-actuator-test/knowledge/${value}`),
    pathResolver: {
      ...actual.pathResolver,
      rootDir: vi.fn(() => '/tmp/terminal-actuator-test'),
      rootResolve: vi.fn((value: string) => value),
      shared: vi.fn((value = '') => `/tmp/terminal-actuator-test/active/shared/${value}`),
      sharedTmp: vi.fn((value = '') => `/tmp/terminal-actuator-test/active/shared/tmp/${value}`),
      knowledge: vi.fn((value: string) => `/tmp/terminal-actuator-test/knowledge/${value}`),
      resolve: vi.fn((value: string) => value),
    },
  };
});
vi.mock('@agent/core/recovery-policy', () => ({
  createGovernedRetryOptionsBuilder:
    (input: { defaults: Record<string, unknown> }) => (override?: Record<string, unknown>) => ({
      ...input.defaults,
      ...(override || {}),
      shouldRetry: vi.fn(() => true),
    }),
}));
vi.mock('@agent/core/async-utils', () => ({
  retry: mocks.retry,
  getRetryDefaults: vi.fn(() => ({
    maxRetries: 2,
    initialDelayMs: 250,
    maxDelayMs: 2000,
    factor: 2,
    jitter: true,
  })),
}));
vi.mock('@agent/core/pipeline/op-preflight', () => ({
  runOpPreflight: mocks.runOpPreflight,
  OP_GOVERNANCE_STAMP_KEYS: ['_effect', '_resource_ref', '_egress_taint'],
}));
vi.mock('@agent/core/pipeline/op-preflight-defaults', () => ({
  ensureDefaultOpPreflight: mocks.ensureDefaultOpPreflight,
}));

describe('terminal-actuator computer_interaction adapter', () => {
  beforeEach(() => {
    ptyState.sessions.clear();
  });

  it('spawns shell_command interactions as terminal sessions', async () => {
    const { handleAction } = await import('./index');
    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      action: {
        type: 'shell_command',
        text: 'echo hello',
      },
    } as any);

    expect(result.status).toBe('created');
    expect(result.sessionId).toBeDefined();
    // Spawn must disclose that the session is in-process and cannot persist
    // across separate invocations — an honest 'created', not a false promise.
    expect(result.persistent).toBe(false);
    expect(result.session_scope).toBe('process');
    expect(String(result.note)).toMatch(/envelope|daemon/);
  });

  it('lists terminal sessions through the computer_interaction contract', async () => {
    const { handleAction } = await import('./index');
    await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      action: {
        type: 'shell_command',
        text: 'echo hello',
      },
    } as any);

    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      action: {
        type: 'list_terminal_sessions',
      },
    } as any);

    expect(result.status).toBe('listed');
    expect(result.sessions).toHaveLength(1);
  });
});

describe('terminal-actuator SDK dispatch (pipeline / ADF path)', () => {
  beforeEach(() => {
    ptyState.sessions.clear();
  });

  it('maps action ops to { action, params } and *_terminal ops to computer_interaction', async () => {
    const { actuator } = await import('./index');
    const spawned = await actuator.dispatch('spawn_terminal', {
      shell: '/bin/bash',
      cwd: 'active/shared/tmp',
    });
    expect(spawned).toMatchObject({ ok: true, output: { status: 'created' } });

    const listed = await actuator.dispatch('list_terminal_sessions', {});
    expect(listed).toMatchObject({ ok: true, output: { status: 'listed' } });
    expect((listed.output as { sessions: unknown[] }).sessions).toHaveLength(1);

    const direct = await actuator.dispatch('list', {});
    expect((direct.output as { sessions: unknown[] }).sessions).toHaveLength(1);

    const sessionId = (spawned.output as { sessionId: string }).sessionId;
    await expect(actuator.dispatch('kill_terminal', { sessionId })).resolves.toMatchObject({
      ok: true,
    });
  });

  it('write_terminal forwards the whole key sequence, not only the first key', async () => {
    const { actuator } = await import('./index');
    const { ptyEngine } = await import('@agent/core/shell/pty-engine');
    const spawned = await actuator.dispatch('spawn_terminal', { shell: '/bin/bash' });
    const sessionId = (spawned.output as { sessionId: string }).sessionId;
    vi.mocked(ptyEngine.write).mockClear();
    await expect(
      actuator.dispatch('write_terminal', { sessionId, keys: ['C-c', 'Up', 'Enter'] })
    ).resolves.toMatchObject({ ok: true });
    expect(ptyEngine.write).toHaveBeenCalledWith(sessionId, 'C-c+Up+Enter');
  });
});

describe('terminal-actuator direct actions', () => {
  it('explains unsupported resize on a running pipe fallback', async () => {
    const { handleAction } = await import('./terminal-actuator-helpers.js');
    const { ptyEngine } = await import('@agent/core/shell/pty-engine');
    ptyState.sessions.set('pipe-session', {
      status: 'running',
      adapter: { supportsResize: false },
    });
    vi.mocked(ptyEngine.resize).mockReturnValueOnce(false);
    const result = await handleAction({
      action: 'resize',
      params: { sessionId: 'pipe-session', cols: 100, rows: 30 },
    });
    expect(result.status).toBe('failed');
    expect(result.success).toBe(false);
    expect(result.error).toContain('pipe fallback that cannot resize');
  });

  it.each(['poll', 'write', 'resize', 'kill'] as const)(
    'reports a missing session as a failed %s operation',
    async (action) => {
      const { handleAction } = await import('./terminal-actuator-helpers.js');
      const { ptyEngine } = await import('@agent/core/shell/pty-engine');
      if (action !== 'poll') vi.mocked(ptyEngine[action]).mockReturnValueOnce(false);
      const result = await handleAction({
        action,
        params: { sessionId: 'nonexistent-session', data: 'x', cols: 100, rows: 30 },
      });
      expect(result.status).toBe('failed');
      expect(result.error).toContain('nonexistent-session');
      if (action !== 'poll') expect(result.success).toBe(false);
    }
  );

  beforeEach(() => {
    ptyState.sessions.clear();
  });

  it('spawn action creates a new terminal session', async () => {
    const { handleAction } = await import('./index');
    const result = await handleAction({
      action: 'spawn',
      params: {
        shell: '/bin/bash',
        cwd: 'active/shared/tmp',
      },
    } as any);

    expect(result.status).toBe('created');
    expect(result.sessionId).toBeDefined();
  });

  it('drops execution-authority keys from a caller-supplied spawn env (DR-01)', async () => {
    const { handleAction } = await import('./index');
    const { ptyEngine } = await import('@agent/core/shell/pty-engine');
    await handleAction({
      action: 'spawn',
      params: {
        env: {
          FOO: 'bar',
          SYSTEM_ROLE: 'ecosystem_architect',
          MISSION_ROLE: 'mission_controller',
          KYBERION_BASE_ROLE: 'sovereign',
          KYBERION_DELEGATED_ROLE: 'ecosystem_architect@terminal_bridge',
          KYBERION_SUDO: 'true',
        },
      },
    } as unknown as Parameters<typeof handleAction>[0]);
    const calls = vi.mocked(ptyEngine.spawn).mock.calls;
    // The agent-driven PTY is always marked; a caller cannot remove the marker.
    expect(calls[calls.length - 1]?.[3]).toEqual({ FOO: 'bar', KYBERION_RUN_ORIGIN: 'agent' });
  });

  it('list action returns all sessions', async () => {
    const { handleAction } = await import('./index');
    await handleAction({ action: 'spawn', params: {} } as any);
    await handleAction({ action: 'spawn', params: {} } as any);

    const result = await handleAction({ action: 'list', params: {} } as any);
    expect(result.sessions).toHaveLength(2);
    expect(mocks.retry).toHaveBeenCalled();
  });

  it('poll action requires sessionId', async () => {
    const { handleAction } = await import('./index');
    await expect(handleAction({ action: 'poll', params: {} } as any)).rejects.toThrow(
      'sessionId is required'
    );
  });

  it('poll action returns session output', async () => {
    const { handleAction } = await import('./index');
    const spawned = await handleAction({ action: 'spawn', params: {} } as any);
    const result = await handleAction({
      action: 'poll',
      params: { sessionId: spawned.sessionId },
    } as any);

    expect(result.output).toBeDefined();
  });

  it('write action requires sessionId', async () => {
    const { handleAction } = await import('./index');
    await expect(
      handleAction({ action: 'write', params: { data: 'hello' } } as any)
    ).rejects.toThrow('sessionId is required');
  });

  it('write action requires data or keys', async () => {
    const { handleAction } = await import('./index');
    const spawned = await handleAction({ action: 'spawn', params: {} } as any);
    await expect(
      handleAction({ action: 'write', params: { sessionId: spawned.sessionId } } as any)
    ).rejects.toThrow('data or keys is required');
  });

  it('write action with data succeeds', async () => {
    const { handleAction } = await import('./index');
    const spawned = await handleAction({ action: 'spawn', params: {} } as any);
    const result = await handleAction({
      action: 'write',
      params: { sessionId: spawned.sessionId, data: 'echo hello\n' },
    } as any);

    expect(result.success).toBe(true);
  });

  it('write action with keys succeeds', async () => {
    const { handleAction } = await import('./index');
    const spawned = await handleAction({ action: 'spawn', params: {} } as any);
    const result = await handleAction({
      action: 'write',
      params: { sessionId: spawned.sessionId, keys: ['Enter'] },
    } as any);

    expect(result.success).toBe(true);
  });

  it('resize action requires sessionId', async () => {
    const { handleAction } = await import('./index');
    await expect(
      handleAction({ action: 'resize', params: { cols: 80, rows: 24 } } as any)
    ).rejects.toThrow('sessionId is required');
  });

  it('resize action requires cols and rows', async () => {
    const { handleAction } = await import('./index');
    const spawned = await handleAction({ action: 'spawn', params: {} } as any);
    await expect(
      handleAction({ action: 'resize', params: { sessionId: spawned.sessionId } } as any)
    ).rejects.toThrow('cols and rows are required');
  });

  it('resize action succeeds with valid params', async () => {
    const { handleAction } = await import('./index');
    const spawned = await handleAction({ action: 'spawn', params: {} } as any);
    const result = await handleAction({
      action: 'resize',
      params: { sessionId: spawned.sessionId, cols: 120, rows: 40 },
    } as any);

    expect(result.success).toBe(true);
  });

  it('kill action requires sessionId', async () => {
    const { handleAction } = await import('./index');
    await expect(handleAction({ action: 'kill', params: {} } as any)).rejects.toThrow(
      'sessionId is required'
    );
  });

  it('kill action terminates a session', async () => {
    const { handleAction } = await import('./index');
    const spawned = await handleAction({ action: 'spawn', params: {} } as any);
    const result = await handleAction({
      action: 'kill',
      params: { sessionId: spawned.sessionId },
    } as any);

    expect(result.success).toBe(true);
  });

  it('unsupported action throws error', async () => {
    const { handleAction } = await import('./index');
    await expect(
      handleAction({ action: 'unsupported_action' as any, params: {} } as any)
    ).rejects.toThrow('Unsupported terminal action');
  });

  it('poll action with threadId and persona returns messages', async () => {
    const { handleAction } = await import('./index');
    const spawned = await handleAction({
      action: 'spawn',
      params: { threadId: 'thread-1' },
    } as any);

    const result = await handleAction({
      action: 'poll',
      params: {
        sessionId: spawned.sessionId,
        threadId: 'thread-1',
        persona: 'KYBERION-PRIME',
      },
    } as any);

    expect(result.messages).toBeDefined();
    expect(Array.isArray(result.messages)).toBe(true);
    expect(mocks.retry).toHaveBeenCalled();
  });
});

describe('terminal-actuator computer_interaction edge cases', () => {
  beforeEach(() => {
    ptyState.sessions.clear();
    mocks.retry.mockClear();
  });

  it('poll_terminal requires session_id', async () => {
    const { handleAction } = await import('./index');
    await expect(
      handleAction({
        version: '0.1',
        kind: 'computer_interaction',
        action: { type: 'poll_terminal' },
      } as any)
    ).rejects.toThrow('session_id');
  });

  it('write_terminal requires session_id', async () => {
    const { handleAction } = await import('./index');
    await expect(
      handleAction({
        version: '0.1',
        kind: 'computer_interaction',
        action: { type: 'write_terminal', text: 'hello' },
      } as any)
    ).rejects.toThrow('session_id');
  });

  it('kill_terminal requires session_id', async () => {
    const { handleAction } = await import('./index');
    await expect(
      handleAction({
        version: '0.1',
        kind: 'computer_interaction',
        action: { type: 'kill_terminal' },
      } as any)
    ).rejects.toThrow('session_id');
  });

  it('spawn_terminal creates a session', async () => {
    const { handleAction } = await import('./index');
    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      action: {
        type: 'spawn_terminal',
        shell: '/bin/bash',
        cwd: 'active/shared/tmp',
      },
    } as any);

    expect(result.status).toBe('created');
    expect(result.sessionId).toBeDefined();
  });

  it('rejects a spawn cwd outside the repository root', async () => {
    const { handleAction } = await import('./index');

    await expect(
      handleAction({
        action: 'spawn',
        params: { cwd: '../../etc' },
      } as any)
    ).rejects.toThrow('[RESOURCE_PATH_SCOPE]');
  });

  it('poll_terminal returns session output', async () => {
    const { handleAction } = await import('./index');
    const spawned = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      action: { type: 'spawn_terminal' },
    } as any);

    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      session_id: spawned.sessionId,
      action: { type: 'poll_terminal' },
    } as any);

    expect(result.output).toBeDefined();
    expect(mocks.retry).toHaveBeenCalled();
  });

  it('write_terminal sends data to session', async () => {
    const { handleAction } = await import('./index');
    const spawned = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      action: { type: 'spawn_terminal' },
    } as any);

    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      session_id: spawned.sessionId,
      action: { type: 'write_terminal', text: 'echo hello\n' },
    } as any);

    expect(result.success).toBe(true);
  });

  it('kill_terminal terminates a session', async () => {
    const { handleAction } = await import('./index');
    const spawned = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      action: { type: 'spawn_terminal' },
    } as any);

    const result = await handleAction({
      version: '0.1',
      kind: 'computer_interaction',
      session_id: spawned.sessionId,
      action: { type: 'kill_terminal' },
    } as any);

    expect(result.success).toBe(true);
  });

  it('unsupported computer_interaction action throws error', async () => {
    const { handleAction } = await import('./index');
    await expect(
      handleAction({
        version: '0.1',
        kind: 'computer_interaction',
        action: { type: 'unsupported_action' },
      } as any)
    ).rejects.toThrow('Unsupported computer interaction action');
  });
});

describe('terminal llm_decide op (AR-07 rollout)', () => {
  it('decides on an explicit observation and reports status ok', async () => {
    const { handleAction } = await import('./index');
    const result = await handleAction({
      action: 'llm_decide',
      params: {
        goal: 'should we retry the failing command?',
        observation: 'output: connection timed out (3 attempts)',
        options: ['retry', 'abort'],
      },
    } as any);
    expect(result.status).toBe('ok');
    expect(result.decision).toEqual({ decision: 'retry' });
    expect(mocks.executeLlmDecideOp).toHaveBeenCalled();
  });

  it('requires an explicit observation (no pipeline ctx on this actuator)', async () => {
    const { handleAction } = await import('./index');
    await expect(
      handleAction({ action: 'llm_decide', params: { goal: 'pick something' } } as any)
    ).rejects.toThrow('requires params.observation');
  });
});
