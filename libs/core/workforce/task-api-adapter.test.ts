import { describe, expect, it, vi } from 'vitest';
import './worker-goal-driver.js';
import { TaskApiAdapter } from './task-api-adapter.js';
import type { TaskToolRuntime } from './task-tool-runtime.js';
import type {
  GenerateWithToolsResult,
  ToolDefinition,
  ReasoningCallOptions,
} from '../reasoning/reasoning-backend.js';
import { WorkerEventStream } from './worker-event-stream.js';
import { DynamicInjectionRegistry } from '../reasoning/dynamic-injection.js';

function runtime(): TaskToolRuntime {
  return {
    binding: {
      scope: { scope_kind: 'task', tier: 'public', mission_id: 'MSN-API-TASK', task_id: 'report' },
      actorId: 'api-worker',
      workItemId: 'api-work',
      taskId: 'report',
      missionId: 'MSN-API-TASK',
      leaseId: 'api-lease',
      capabilityProfile: 'implementer',
      readRoots: [],
      writeRoots: [],
    },
    definitions: [
      {
        name: 'make_report',
        description: 'Produce report',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
    execute: vi.fn(async () => ({ path: 'evidence/report.md' })),
    assertCurrent: vi.fn(),
  };
}
const loopOptions = () => ({
  stream: new WorkerEventStream(),
  injectionRegistry: new DynamicInjectionRegistry(),
  auditToolCall: vi.fn(),
});
describe('provider-neutral task API adapter', () => {
  it.each([false, true])(
    'uses function tools and model routing with isolated CLI=%s',
    async (isolated) => {
      const bound = runtime();
      const outputs: GenerateWithToolsResult[] = [
        { toolCalls: [{ name: 'make_report', input: {} }] },
        {
          text: 'TASK_RESULT: report verified',
          toolCalls: [
            { name: 'goal_update', input: { status: 'complete', reason: 'report verified' } },
          ],
        },
      ];
      const generateWithTools = vi.fn(
        async (_prompt: string, _tools: ToolDefinition[], _options?: ReasoningCallOptions) =>
          outputs.shift()!
      );
      const adapter = new TaskApiAdapter({
        mode: isolated ? 'claude-cli' : 'fake-api',
        modelId: 'provider-model',
        runtime: bound,
        backend: { generateWithTools },
        isolateNativeTools: isolated,
        loopOptions: loopOptions(),
      });
      const response = await adapter.ask('Create report');
      expect(response).toMatchObject({
        stopReason: 'end_turn',
        text: 'TASK_RESULT: report verified',
      });
      expect(bound.execute).toHaveBeenCalledWith(
        { name: 'make_report', arguments: {} },
        expect.any(AbortSignal)
      );
      expect(generateWithTools).toHaveBeenCalledWith(
        expect.stringContaining('Create report'),
        expect.arrayContaining([expect.objectContaining({ name: 'make_report' })]),
        expect.objectContaining({
          model: 'provider-model',
          capability_profile: isolated ? 'planner' : 'implementer',
          signal: expect.any(AbortSignal),
        })
      );
      expect(generateWithTools.mock.calls[1]?.[0]).toContain('evidence/report.md');
    }
  );
  it('refuses a backend without tool support instead of returning text-only success', async () => {
    const adapter = new TaskApiAdapter({ mode: 'text-only', runtime: runtime(), backend: {} });
    await expect(adapter.boot()).rejects.toThrow('TASK_TOOL_CAPABILITY_UNAVAILABLE');
  });
  it('discards late provider tool calls after cancellation even when backend ignores its signal', async () => {
    const bound = runtime();
    const controller = new AbortController();
    const adapter = new TaskApiAdapter({
      mode: 'fake-api',
      runtime: bound,
      loopOptions: loopOptions(),
      backend: {
        generateWithTools: async () => {
          controller.abort();
          return { toolCalls: [{ name: 'make_report', input: {} }] };
        },
      },
    });
    await expect(adapter.ask('Create report', { signal: controller.signal })).rejects.toThrow(
      'TASK_TOOL_CANCELLED'
    );
    expect(bound.execute).not.toHaveBeenCalled();
  });

  it('honors a host loop cancellation before starting the provider', async () => {
    const reason = new Error('host deadline');
    const generateWithTools = vi.fn();
    const adapter = new TaskApiAdapter({
      mode: 'fake-api',
      runtime: runtime(),
      loopOptions: { ...loopOptions(), signal: AbortSignal.abort(reason) },
      backend: { generateWithTools },
    });
    await expect(adapter.ask('Create report')).rejects.toMatchObject({
      message: expect.stringContaining('TASK_TOOL_CANCELLED'),
      cause: reason,
    });
    expect(generateWithTools).not.toHaveBeenCalled();
  });

  it('waits for an interrupted task Pipeline to finish its checkpoint before returning', async () => {
    const bound = runtime();
    const name = 'kyberion_task_run_pipeline';
    bound.definitions[0].name = name;
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const interrupted = Promise.withResolvers<void>();
    const checkpoint = Promise.withResolvers<void>();
    vi.mocked(bound.execute).mockImplementation(async (_call, signal) => {
      signal?.addEventListener('abort', () => interrupted.resolve(), { once: true });
      started.resolve();
      await checkpoint.promise;
      return { path: 'late' };
    });
    const adapter = new TaskApiAdapter({
      mode: 'fake-api',
      runtime: bound,
      loopOptions: loopOptions(),
      backend: {
        generateWithTools: async () => ({ toolCalls: [{ name, input: {} }] }),
      },
    });
    const returned = vi.fn();
    const result = adapter.ask('Run the task Pipeline', { signal: controller.signal });
    const checked = expect(result.finally(returned)).rejects.toThrow('TASK_TOOL_CANCELLED');
    await started.promise;
    controller.abort();
    await interrupted.promise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(returned).not.toHaveBeenCalled();
    checkpoint.resolve();
    await checked;
    expect(returned).toHaveBeenCalledOnce();
  });

  it('signals a running provider when a bound dependency is no longer valid', async () => {
    const bound = runtime();
    bound.monitorDependencyValidity = true;
    const withdrawn = new Error('Required receipt withdrawn');
    const adapter = new TaskApiAdapter({
      mode: 'fake-api',
      runtime: bound,
      loopOptions: loopOptions(),
      backend: {
        generateWithTools: async (_prompt, _tools, options) => {
          vi.mocked(bound.assertCurrent).mockImplementation(() => { throw withdrawn; });
          await vi.advanceTimersByTimeAsync(1_000);
          expect(options?.signal?.reason).toBe(withdrawn);
          return { toolCalls: [{ name: 'make_report', input: {} }] };
        },
      },
    });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      await expect(adapter.ask('Create report')).rejects.toThrow('TASK_TOOL_CANCELLED');
      expect(bound.execute).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
