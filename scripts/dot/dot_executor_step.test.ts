import { runSteps } from '../pipeline/pipeline-execution-part-execution.js';
import { randomUUID } from 'node:crypto';
import { getDefaultLifecycleHookEngine } from '@agent/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DotCharter } from '@agent/core/dot/dot-charter';
import type { WorkItem } from '@agent/core/workforce/work-coordination-types';
import {
  claimWorkItem,
  clearWorkCoordinationNamespace,
  clearWorkCoordinationStore,
  createWorkItem,
  expireWorkItemLeases,
  getWorkItem,
  releaseWorkItem,
  setWorkCoordinationNamespace,
} from '@agent/core/workforce/work-coordination';
import {
  safeExecResultAsync,
  safeMkdir,
  safeReadFile,
  safeRmSync,
  safeWriteFile,
} from '@agent/core/secure-io';
import * as reasoningBackend from '@agent/core/reasoning/reasoning-backend';
import { withExecutionContextAsync } from '@agent/core/authority';
import {
  stubReasoningBackend,
  type ReasoningBackend,
} from '@agent/core/reasoning/reasoning-backend';
import {
  DOT_EXECUTOR_DELEGATE_OPTIONS,
  DOT_EXECUTOR_SUPERVISOR_STEP,
  buildDotExecutorPorts,
  delegateDotText,
  runDotExecutorStep,
} from './dot_executor_step.js';
import { DOT_SUPERVISOR_STEPS } from './dot_supervisor_extensions.js';
import {
  isDotExecutorPreEffectError,
  isDotExecutorPreEffectNonRetryable,
  isDotExecutorStaleAttemptError,
} from '@agent/core/dot/dot-executor';

const CHARTER: DotCharter = {
  kind: 'dot-charter',
  dot_id: 'step-dot',
  version: '1.0.0',
  title: 'Step dot',
  purpose: 'p',
  status: 'active',
  scope: { tier: 'public' },
  goal: { statement: 'g' },
  attention: { triggers: [{ kind: 'cron', cron: '0 9 * * *' }] },
  authority: {
    authority_role: 'infrastructure_sentinel',
    allowed_pipelines: ['pipelines/ok.json'],
  },
  notification: { deliver_to: { surface: 'slack', channel: '#ops' } },
  runtime: { heartbeat_id: 'dot-step-dot' },
};

const toolBackend: ReasoningBackend = {
  ...stubReasoningBackend,
  name: 'anthropic',
  generateWithTools: async () => ({ text: '', toolCalls: [] }) as never,
};
const textBackend: ReasoningBackend = {
  ...stubReasoningBackend,
  name: 'claude-cli',
  delegateTaskHandle: undefined,
  delegateTask: vi.fn(async (prompt: string) => `answer to ${prompt.length} chars`),
};

afterEach(() => {
  vi.unstubAllEnvs();
  safeRmSync('active/shared/tmp/dot-executor-step-tests', { recursive: true, force: true });
});

describe('buildDotExecutorPorts', () => {
  it('keeps the diagnostic pipeline port provider-free and refuses every conversational port', async () => {
    const c: DotCharter = {
      ...CHARTER,
      scope: { tier: 'public', tenant_slug: 'acme' },
      attention: { triggers: [] },
      authority: {
        authority_role: 'infrastructure_sentinel',
        allowed_execution_shapes: ['pipeline'],
        allowed_pipelines: ['pipelines/front-desk-request-receipt.json'],
      },
      decisions: { default_decision: 'approve' },
      notification: {
        delivery_mode: 'inbox',
        deliver_to: { surface: 'surface', channel: 'inbox' },
      },
      runtime: { ...CHARTER.runtime, execution_mode: 'front_desk_diagnostic' },
    };
    const goalDriver = vi.fn();
    const executePipeline = vi.fn(async () => ({
      status: 'succeeded' as const,
      summary: 'verified',
    }));
    const ports = buildDotExecutorPorts(c, {
      get backend(): never {
        throw new Error('diagnostic must not resolve a provider');
      },
      goalDriver,
      executePipeline,
    });
    expect(ports.goalMode?.(c)).toEqual({
      unavailable: expect.stringContaining('no model execution'),
    });
    await expect(ports.runGoalTurn({ objective: 'do work' })).rejects.toThrow(
      'no reasoning backend'
    );
    await expect(ports.delegateText('do work', 1000)).rejects.toThrow('no reasoning backend');
    expect(goalDriver).not.toHaveBeenCalled();
    expect(
      await ports.runPipeline('pipelines/front-desk-request-receipt.json', { approved: true })
    ).toEqual({ status: 'succeeded', summary: 'verified' });
    expect(executePipeline).toHaveBeenCalledOnce();
    await expect(ports.runPipeline('pipelines/other.json', {})).rejects.toThrow(
      'only the front-desk receipt pipeline'
    );
    expect(executePipeline).toHaveBeenCalledOnce();
    const malformed = {
      ...c,
      runtime: { ...c.runtime, execution_mode: 'unknown' },
    } as unknown as DotCharter;
    expect(() =>
      buildDotExecutorPorts(malformed, {
        get backend(): never {
          throw new Error('provider must stay untouched');
        },
      })
    ).toThrow('Invalid front_desk_diagnostic');
  });

  it('drives the goal loop with the resolved tool backend and surfaces the final report', async () => {
    const goalDriver = vi.fn(async () => ({
      goalId: 'g',
      finalState: 'complete',
      goal: { terminalReason: 'reason' },
      turnsRun: 1,
      rewindCount: 0,
      persisted: null,
      finalReport: 'did it',
    }));
    const ports = buildDotExecutorPorts(CHARTER, {
      backend: toolBackend,
      goalDriver: goalDriver as never,
    });
    expect(ports.goalMode?.(CHARTER)).toBe('tool');
    const result = await ports.runGoalTurn({ objective: 'x', toolRole: 'infrastructure_sentinel' });
    expect(goalDriver).toHaveBeenCalledWith(expect.objectContaining({ objective: 'x' }));
    // An observer over the resolved backend: data members read through, every
    // method is an explicit wrapper (never inherited through a prototype).
    const passed = (goalDriver.mock.calls[0] as unknown as [{ backend: ReasoningBackend }])[0]
      .backend;
    expect(passed.name).toBe(toolBackend.name);
    expect(passed.divergePersonas).not.toBe(toolBackend.divergePersonas);
    expect(passed.divergePersonas).toBe(passed.divergePersonas);
    expect(result.finalText).toBe('did it');
  });

  it('classifies a goal driver that threw before any model call as a pre-effect failure', async () => {
    const early = vi.fn(async () => {
      throw new Error('driver config invalid');
    });
    const ports = buildDotExecutorPorts(CHARTER, {
      backend: toolBackend,
      goalDriver: early as never,
    });
    const error = await ports.runGoalTurn({ objective: 'x' }).catch((e: unknown) => e);
    expect(isDotExecutorPreEffectError(error)).toBe(true);
    expect(String(error)).toMatch(/before its first model call: driver config invalid/);

    const late = vi.fn(async (options: { backend: ReasoningBackend }) => {
      await options.backend.generateWithTools?.([] as never, [] as never);
      throw new Error('crashed mid-turn');
    });
    const midTurn = buildDotExecutorPorts(CHARTER, {
      backend: toolBackend,
      goalDriver: late as never,
    });
    const uncertain = await midTurn.runGoalTurn({ objective: 'x' }).catch((e: unknown) => e);
    expect(isDotExecutorPreEffectError(uncertain)).toBe(false);
    expect(String(uncertain)).toMatch(/crashed mid-turn/);

    // Non-model members do not count as a model call; model calls keep `this`.
    const thisSeen: unknown[] = [];
    const bound: ReasoningBackend = {
      ...toolBackend,
      generateWithTools: async function (this: unknown) {
        thisSeen.push(this);
        return { text: '', toolCalls: [] } as never;
      },
    };
    const readsOnly = vi.fn(async (options: { backend: ReasoningBackend }) => {
      void options.backend.name;
      options.backend.getRuntimeInstructions?.();
      throw new Error('gave up before the model');
    });
    const before = await buildDotExecutorPorts(CHARTER, {
      backend: bound,
      goalDriver: readsOnly as never,
    })
      .runGoalTurn({ objective: 'x' })
      .catch((e: unknown) => e);
    expect(isDotExecutorPreEffectError(before)).toBe(true);
    const calls = vi.fn(async (options: { backend: ReasoningBackend }) => {
      await options.backend.generateWithTools?.([] as never, [] as never);
      throw new Error('after the model');
    });
    const after = await buildDotExecutorPorts(CHARTER, {
      backend: bound,
      goalDriver: calls as never,
    })
      .runGoalTurn({ objective: 'x' })
      .catch((e: unknown) => e);
    expect(isDotExecutorPreEffectError(after)).toBe(false);
    expect(thisSeen).toEqual([bound]);
  });

  it('fails closed: a backend member outside the non-model denylist counts as a model call', async () => {
    const thisSeen: unknown[] = [];
    const backend: ReasoningBackend = {
      ...toolBackend,
      divergePersonas: async function (this: unknown) {
        thisSeen.push(this);
        return [];
      },
    };
    const metadataOnly = vi.fn(async (options: { backend: ReasoningBackend }) => {
      options.backend.getRuntimeProviderName?.();
      options.backend.requiresNativeSubagent?.();
      await options.backend.resetSession?.();
      throw new Error('gave up before the model');
    });
    const before = await buildDotExecutorPorts(CHARTER, {
      backend,
      goalDriver: metadataOnly as never,
    })
      .runGoalTurn({ objective: 'x' })
      .catch((e: unknown) => e);
    expect(isDotExecutorPreEffectError(before)).toBe(true);

    // divergePersonas is not on any allowlist: reaching it means the failure is
    // uncertain (quarantined), never retried as pre-effect.
    const unlisted = vi.fn(async (options: { backend: ReasoningBackend }) => {
      await options.backend.divergePersonas({} as never);
      throw new Error('crashed after diverging');
    });
    const uncertain = await buildDotExecutorPorts(CHARTER, {
      backend,
      goalDriver: unlisted as never,
    })
      .runGoalTurn({ objective: 'x' })
      .catch((e: unknown) => e);
    expect(isDotExecutorPreEffectError(uncertain)).toBe(false);
    expect(String(uncertain)).toMatch(/crashed after diverging/);
    expect(thisSeen).toEqual([backend]);
  });

  it('classifies a missing pipeline as a pre-effect failure before any step runs', async () => {
    const ports = buildDotExecutorPorts(CHARTER, { backend: textBackend });
    const error = await ports
      .runPipeline('pipelines/dot-executor-step-missing.json', {})
      .catch((e: unknown) => e);
    expect(isDotExecutorPreEffectError(error)).toBe(true);
    expect(String(error)).toMatch(/could not be loaded/);
  });

  it('refuses a tenant pipeline before start when its run journal cannot be created', async () => {
    // Real permission floors: the charter role bound to another tenant may
    // not create this tenant's confidential run journal.
    vi.stubEnv('VITEST', '');
    const tenantCharter: DotCharter = {
      ...CHARTER,
      scope: { tier: 'confidential', tenant_slug: 'tenant-acme', organization_id: 'tenant-acme' },
      authority: {
        authority_role: 'organization_operator',
        allowed_pipelines: ['pipelines/continuous-operations-report.json'],
      },
    };
    const ports = buildDotExecutorPorts(tenantCharter, { backend: textBackend });
    const error = await withExecutionContextAsync(
      'organization_operator',
      () => ports.runPipeline('pipelines/continuous-operations-report.json', {}),
      'worker',
      'tenant-other',
      'tenant-other'
    ).catch((e: unknown) => e);
    expect(isDotExecutorPreEffectError(error)).toBe(true);
    expect(isDotExecutorPreEffectNonRetryable(error)).toBe(true);
    expect(String(error)).toMatch(/refused before start: \[PIPELINE_JOURNAL\]/);
  });

  it('classifies a pipeline whose attempt is no longer current as stale, never retryable', async () => {
    // No current WorkItem attempt: the engine's ownership fence refuses at once.
    const ports = buildDotExecutorPorts(CHARTER, { backend: textBackend });
    const error = await ports
      .runPipeline('pipelines/continuous-operations-report.json', {})
      .catch((e: unknown) => e);
    expect(isDotExecutorStaleAttemptError(error)).toBe(true);
    expect(isDotExecutorPreEffectError(error)).toBe(false);
    expect(String(error)).toMatch(/no longer current/);
  });

  it('classifies a pipeline that did not start as a retryable pre-effect failure', async () => {
    const ports = buildDotExecutorPorts(CHARTER, { backend: textBackend });
    const error = await ports
      .runPipeline('pipelines/continuous-operations-report.json', {}, AbortSignal.abort('stop'))
      .catch((e: unknown) => e);
    expect(isDotExecutorPreEffectError(error)).toBe(true);
    expect(isDotExecutorPreEffectNonRetryable(error)).toBe(false);
    expect(String(error)).toMatch(/did not start/);
  });

  it('passes cancellation into the production Pipeline port after the run starts', async () => {
    const key = randomUUID();
    const ref = `active/shared/tmp/dot-signal-${key}.json`;
    const controller = new AbortController();
    const entered = vi.fn();
    setWorkCoordinationNamespace(`dot-pipeline-signal-${key}`);
    const dispose = getDefaultLifecycleHookEngine().register({
      id: `cancel-dot-pipeline-${key}`,
      event: 'pre_tool_use',
      matcher: '^core:wait$',
      handler() {
        entered();
        setImmediate(() => controller.abort(new Error('Dot runner cancelled live pipeline')));
        return { block: false };
      },
    });
    try {
      safeWriteFile(
        ref,
        JSON.stringify({
          pipeline_id: 'dot-cancellation-fixture',
          steps: [{ op: 'core:wait', params: { duration_ms: 60_000 } }],
        })
      );
      const work = createWorkItem({
        title: 'Signal fixture',
        description: 'Verify cancellation',
        status: 'ready',
      });
      const { item } = claimWorkItem({
        itemId: work.item_id,
        actorPeerId: 'dot:step-dot',
        purpose: 'test',
      });
      const ports = buildDotExecutorPorts(CHARTER, { backend: textBackend });
      await expect(
        ports.runPipeline(
          ref,
          {
            work_item_id: item.item_id,
            attempt_id: item.current_attempt_id,
            lease_id: item.lease_id,
          },
          controller.signal
        )
      ).rejects.toThrow('Dot runner cancelled live pipeline');
      expect(entered).toHaveBeenCalledOnce();
    } finally {
      dispose();
      controller.abort();
      safeRmSync(ref, { force: true });
      clearWorkCoordinationStore();
      clearWorkCoordinationNamespace();
    }
  });

  it.each(['wait', 'command'] as const)(
    'stops a Pipeline %s after a separate process adds a dependency',
    async (mode) => {
      const key = randomUUID();
      const namespace = `dot-pipeline-dependency-${key}`;
      const rootDir = `active/shared/tmp/${namespace}`;
      const ref = `${rootDir}/pipeline.json`;
      const ready = `${rootDir}/command-pid.txt`;
      setWorkCoordinationNamespace(namespace);
      const charter: DotCharter = {
        ...CHARTER,
        authority: {
          ...CHARTER.authority,
          allowed_execution_shapes: ['pipeline'],
          allowed_pipelines: [ref],
        },
      };
      try {
        safeMkdir(rootDir, { recursive: true });
        safeWriteFile(
          ref,
          JSON.stringify({
            pipeline_id: 'dot-dependency-fixture',
            steps: [{ op: 'core:wait', params: { duration_ms: 60_000 } }],
          })
        );
        const predecessor = createWorkItem({
          title: 'Predecessor',
          description: 'Await acceptance',
          status: 'ready',
        });
        const work = createWorkItem({
          title: 'Pipeline',
          description: 'Await current dependencies',
          status: 'ready',
          metadata: {
            dot_id: charter.dot_id,
            action_ref: 'dact-cross-process',
            requested_work_shape: 'pipeline',
            pipeline_ref: ref,
          },
        });
        let mutation: ReturnType<typeof safeExecResultAsync> | undefined;
        const addDependency = () => {
          mutation = safeExecResultAsync(
            process.execPath,
            [
              '--import',
              './scripts/ts-loader.mjs',
              '--input-type=module',
              '-e',
              `import { setWorkCoordinationNamespace, updateWorkItem } from './libs/core/workforce/work-coordination.js';
             setWorkCoordinationNamespace(${JSON.stringify(namespace)});
             updateWorkItem(${JSON.stringify({
               itemId: work.item_id,
               dependsOn: [{ predecessor_item_id: predecessor.item_id, condition: 'accepted' }],
             })});`,
            ],
            { timeoutMs: 30_000 }
          );
        };
        const dispose = getDefaultLifecycleHookEngine().register({
          id: `add-dependency-${key}`,
          event: 'pre_tool_use',
          matcher: '^core:wait$',
          handler() {
            addDependency();
            return { block: false };
          },
        });
        const observedFailure = vi.fn(() => ({ block: false }));
        const disposeFailure = getDefaultLifecycleHookEngine().register({
          id: `observe-aborted-wait-${key}`,
          event: 'post_tool_use_failure',
          matcher: '^core:wait$',
          handler: observedFailure,
        });
        let commandRun: ReturnType<typeof runSteps> | undefined;
        let commandPid: number | undefined;
        try {
          const rows = await runDotExecutorStep(
            new Date(),
            [{ path: 'dots/step-dot.json', charter }],
            {
              backend: textBackend,
              rootDir,
              ...(mode === 'command'
                ? {
                    executePipeline: async (
                      _ref,
                      ctx,
                      _charter,
                      signal,
                      assertExecutionCurrent
                    ) => {
                      commandRun = runSteps(
                        [
                          {
                            op: 'system:exec',
                            params: {
                              command: 'node',
                              args: [
                                '--import',
                                './scripts/ts-loader.mjs',
                                '--input-type=module',
                                '-e',
                                `import { safeWriteFile } from './libs/core/secure-io.js';
                       safeWriteFile(${JSON.stringify(ready)}, String(process.pid));
                       setTimeout(() => {}, 10000);`,
                              ],
                            },
                          },
                        ],
                        ctx,
                        { executionSignal: signal, assertExecutionCurrent, quiet: true }
                      );
                      commandPid = await vi.waitFor(
                        () => {
                          const pid = Number(safeReadFile(ready, { encoding: 'utf8' }));
                          expect(process.kill(pid, 0)).toBe(true);
                          return pid;
                        },
                        { timeout: 20_000 }
                      );
                      addDependency();
                      const outcome = await commandRun;
                      return { status: outcome.status, summary: 'Command ended' };
                    },
                  }
                : {}),
            }
          );
          expect(await mutation).toMatchObject({ status: 0, stderr: '' });
          expect(rows).toMatchObject([
            { status: 'blocked', summary: expect.stringContaining('awaiting accepted') },
          ]);
          expect(getWorkItem(work.item_id)?.status).toBe('blocked');
          if (mode === 'wait') {
            await vi.waitFor(() => expect(observedFailure).toHaveBeenCalledOnce());
          } else {
            expect(commandPid).toBeGreaterThan(0);
            expect(await commandRun).toMatchObject({ status: 'failed' });
            expect(() => process.kill(commandPid!, 0)).toThrow(
              expect.objectContaining({ code: 'ESRCH' })
            );
          }
        } finally {
          disposeFailure();
          dispose();
          await mutation;
          await commandRun;
        }
      } finally {
        clearWorkCoordinationStore();
        clearWorkCoordinationNamespace();
        safeRmSync(rootDir, { recursive: true, force: true });
      }
    },
    60_000
  );

  it('uses a bounded delegated turn when no live tool candidate exists', async () => {
    const ports = buildDotExecutorPorts(CHARTER, { backend: textBackend });
    expect(ports.goalMode?.(CHARTER)).toBe('delegated');
    await expect(ports.delegateText('hello', 5_000)).resolves.toBe('answer to 5 chars');
    const hanging = { ...textBackend, delegateTask: () => new Promise<string>(() => {}) };
    await expect(delegateDotText(hanging, 'p', 10)).rejects.toThrow(/wall_clock budget 10ms/);
  });

  it('requests advisory + planner behavior on delegateTask and delegateTaskHandle', async () => {
    const delegateTask = vi.fn(async () => 'ok');
    await delegateDotText({ ...textBackend, delegateTask }, 'p', 5_000);
    expect(DOT_EXECUTOR_DELEGATE_OPTIONS).toEqual({ advisory: true });
    expect(delegateTask).toHaveBeenCalledWith(
      'p',
      undefined,
      expect.objectContaining({ advisory: true, profile: 'planner' })
    );
    const handle = { join: vi.fn(async () => 'ok'), cancel: vi.fn(async () => {}) };
    const delegateTaskHandle = vi.fn(() => handle as never);
    await delegateDotText({ ...textBackend, delegateTaskHandle }, 'p', 5_000);
    expect(delegateTaskHandle).toHaveBeenCalledWith(
      'p',
      undefined,
      expect.objectContaining({ advisory: true, profile: 'planner' })
    );
  });

  it('falls back to the analyst tier for a planner-refused provider (codex)', async () => {
    const delegateTask = vi.fn(async () => 'ok under analyst');
    await expect(
      delegateDotText({ ...textBackend, name: 'codex-cli', delegateTask }, 'p', 5000)
    ).resolves.toBe('ok under analyst');
    expect(delegateTask).toHaveBeenCalledWith(
      'p',
      undefined,
      expect.objectContaining({ advisory: true, profile: 'analyst' })
    );
    // planner was never invoked — codex honestly cannot project no-exec.
    expect(delegateTask).toHaveBeenCalledTimes(1);
  });

  it('refuses a provider with no advisory projection at all before invocation', async () => {
    const delegateTask = vi.fn(async () => 'must not execute');
    await expect(
      delegateDotText({ ...textBackend, name: 'agy', delegateTask }, 'p', 5000)
    ).rejects.toThrow('ADVISORY_BACKEND_DENIED');
    expect(delegateTask).not.toHaveBeenCalled();
  });

  it('cancels the delegated turn when the executor deadline aborts', async () => {
    const handle = {
      join: () => new Promise<string>(() => {}),
      cancel: vi.fn(async () => {}),
    };
    const controller = new AbortController();
    const pending = delegateDotText(
      { ...textBackend, delegateTaskHandle: () => handle as never },
      'p',
      60_000,
      controller.signal
    );
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted by the executor deadline/);
    expect(handle.cancel).toHaveBeenCalledTimes(1);
  });

  it('reports the process-default stub as unavailable (items stay unclaimed)', () => {
    vi.stubEnv('KYBERION_REASONING_BACKEND', 'claude-cli');
    const backend = vi
      .spyOn(reasoningBackend, 'getReasoningBackend')
      .mockReturnValue(stubReasoningBackend);
    try {
      const ports = buildDotExecutorPorts(CHARTER, {});
      expect(ports.goalMode?.(CHARTER)).toEqual({ unavailable: expect.any(String) });
    } finally {
      backend.mockRestore();
    }
  });

  it('passes pipeline work to the pipeline port with the charter', async () => {
    const executePipeline = vi.fn(async () => ({ status: 'succeeded' as const, summary: 'ok' }));
    const ports = buildDotExecutorPorts(CHARTER, { backend: textBackend, executePipeline });
    await ports.runPipeline('pipelines/ok.json', { dot_id: 'step-dot' });
    expect(executePipeline).toHaveBeenCalledWith(
      'pipelines/ok.json',
      { dot_id: 'step-dot' },
      CHARTER,
      undefined,
      expect.any(Function)
    );
  });
});

describe('dot-executor supervisor step', () => {
  it.each([toolBackend, textBackend])(
    'refuses task_session work with the $name adapter instead of claiming a text-only completion',
    async (backend) => {
      const goalDriver = vi.fn(async () => ({
        goalId: 'g',
        finalState: 'complete',
        goal: {},
        turnsRun: 1,
        rewindCount: 0,
        persisted: null,
        finalReport: 'claimed to have made the change',
      }));
      const target = {
        item_id: 'unsupported',
        title: 'Change a file',
        description: 'Apply the change',
        status: 'ready',
        version: 1,
        created_at: '2026-10-04T09:00:00Z',
        metadata: {
          dot_id: 'step-dot',
          action_ref: 'dact-task',
          requested_work_shape: 'task_session',
        },
      } as unknown as WorkItem;
      const release = vi.fn(() => ({ item: target, lease: {} as never }));
      const appendInbox = vi.fn();
      const rows = await runDotExecutorStep(
        new Date('2026-10-04T10:00:00Z'),
        [{ path: 'dots/step-dot.json', charter: CHARTER }],
        {
          rootDir: 'active/shared/tmp/dot-executor-step-tests',
          backend,
          goalDriver: goalDriver as never,
          listItems: () => [target],
          claim: () => ({ item: target, lease: { lease_id: 'l1' } as never }),
          release,
          throttle: () => 'normal',
          tokenCapReached: () => false,
          reap: () => ({ expired: [], recovered: [], parked: [], replayed: [] }),
          appendInbox,
          audit: () => {},
        }
      );
      expect(rows).toMatchObject([
        {
          status: 'blocked',
          mode: 'escalated',
          reason_code: 'capability_unavailable',
          report_suppressed: 'capability_unavailable',
          summary: expect.stringContaining('no governed task-session executor'),
        },
      ]);
      expect(goalDriver).not.toHaveBeenCalled();
      // Capability-unavailable results never wake the dot (no report-back inbox row).
      expect(appendInbox).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledWith(expect.objectContaining({ nextStatus: 'archived' }));
    }
  );

  it.each([toolBackend])(
    'runs an advisory task_session through goalTurn when marked advisory ($name)',
    async (backend) => {
      const goalDriver = vi.fn(async () => ({
        goalId: 'g',
        finalState: 'complete',
        goal: {},
        turnsRun: 2,
        rewindCount: 0,
        persisted: null,
        finalReport: 'advisory analysis complete',
      }));
      const target = {
        item_id: 'advisory-ts',
        title: 'Advise on alert dominance',
        description: 'Analyze and advise',
        status: 'ready',
        version: 1,
        created_at: '2026-10-04T09:00:00Z',
        metadata: {
          dot_id: 'step-dot',
          action_ref: 'dact-advisory',
          requested_work_shape: 'task_session',
          task_session_mode: 'advisory',
        },
      } as unknown as WorkItem;
      const rows = await runDotExecutorStep(
        new Date('2026-10-04T10:00:00Z'),
        [
          {
            path: 'dots/step-dot.json',
            charter: {
              ...CHARTER,
              authority: {
                ...CHARTER.authority,
                allowed_execution_shapes: ['task_session', 'pipeline'],
              },
            },
          },
        ],
        {
          rootDir: 'active/shared/tmp/dot-executor-step-tests',
          backend,
          goalDriver: goalDriver as never,
          listItems: () => [target],
          claim: () => ({ item: target, lease: { lease_id: 'l1' } as never }),
          release: vi.fn(() => ({ item: target, lease: {} as never })),
          throttle: () => 'normal',
          tokenCapReached: () => false,
          reap: () => ({ expired: [], recovered: [], parked: [], replayed: [] }),
          appendInbox: vi.fn(),
          audit: () => {},
        }
      );
      expect(goalDriver).toHaveBeenCalled();
      expect(rows).toMatchObject([{ work_item_id: 'advisory-ts', status: 'done' }]);
    }
  );

  it('preserves a legitimate advisory direct reply through the real adapter', async () => {
    const goalDriver = vi.fn(async () => ({
      goalId: 'g',
      finalState: 'complete',
      goal: {},
      turnsRun: 1,
      rewindCount: 0,
      persisted: null,
      finalReport: 'Here is the explanation.',
    }));
    const target = {
      item_id: 'reply',
      title: 'Explain the result',
      description: 'Give an explanation',
      status: 'ready',
      version: 1,
      created_at: '2026-10-04T09:00:00Z',
      metadata: {
        dot_id: 'step-dot',
        action_ref: 'dact-reply',
        requested_work_shape: 'direct_reply',
      },
    } as unknown as WorkItem;
    const rows = await runDotExecutorStep(
      new Date('2026-10-04T10:00:00Z'),
      [{ path: 'dots/step-dot.json', charter: CHARTER }],
      {
        rootDir: 'active/shared/tmp/dot-executor-step-tests',
        backend: toolBackend,
        goalDriver: goalDriver as never,
        listItems: () => [target],
        claim: () => ({ item: target, lease: { lease_id: 'l1' } as never }),
        release: () => ({ item: target, lease: {} as never }),
        throttle: () => 'normal',
        tokenCapReached: () => false,
        reap: () => ({ expired: [], recovered: [], parked: [], replayed: [] }),
        appendInbox: () => {},
        audit: () => {},
      }
    );
    expect(rows).toMatchObject([
      {
        status: 'done',
        summary: expect.stringContaining('advisory result, effects are unverified'),
      },
    ]);
    expect(goalDriver).toHaveBeenCalledWith(
      expect.objectContaining({ systemPrompt: expect.stringContaining('You run read-only') })
    );
    const callArg = (goalDriver as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(callArg?.extraTools).toBeUndefined();
    expect(callArg?.executeTool).toBeUndefined();
  });

  it('wires governed task_session tools when charter allows task_session and runs search -> deliverable -> cite', async () => {
    const goalDriver = vi.fn(async (opts: Record<string, unknown>) => {
      const executeTool = opts.executeTool as (call: {
        name: string;
        input: Record<string, unknown>;
      }) => Promise<unknown>;
      await executeTool({
        name: 'dot_search_knowledge',
        input: { topic: 'ops', limit: 2 },
      });
      await executeTool({
        name: 'dot_write_scoped_deliverable',
        input: { name: 'report.md', content: '# Report\nDone.\n' },
      });
      await executeTool({
        name: 'dot_cite_knowledge_used',
        input: {
          document_path: 'knowledge/product/evolution/wisdom/generated/ops.md',
          useful: true,
        },
      });
      return {
        goalId: 'g',
        finalState: 'complete',
        goal: {},
        turnsRun: 2,
        rewindCount: 0,
        persisted: null,
        finalReport: 'Completed with scoped deliverable.',
      };
    });
    const target = {
      item_id: 'governed-ts',
      title: 'Research and deliver report',
      description: 'Use governed tools',
      status: 'ready',
      version: 1,
      created_at: '2026-10-04T09:00:00Z',
      metadata: {
        dot_id: 'step-dot',
        action_ref: 'dact-governed-ts',
        requested_work_shape: 'task_session',
      },
    } as unknown as WorkItem;
    const rows = await runDotExecutorStep(
      new Date('2026-10-04T10:00:00Z'),
      [
        {
          path: 'dots/step-dot.json',
          charter: {
            ...CHARTER,
            authority: {
              ...CHARTER.authority,
              allowed_execution_shapes: ['task_session', 'pipeline'],
            },
          },
        },
      ],
      {
        rootDir: 'active/shared/tmp/dot-executor-step-tests',
        backend: toolBackend,
        goalDriver: goalDriver as never,
        listItems: () => [target],
        claim: () => ({ item: target, lease: { lease_id: 'l1' } as never }),
        release: () => ({ item: target, lease: {} as never }),
        throttle: () => 'normal',
        tokenCapReached: () => false,
        reap: () => ({ expired: [], recovered: [], parked: [], replayed: [] }),
        appendInbox: () => {},
        audit: () => {},
        taskToolDeps: {
          findKnowledge: vi.fn(async () => [
            {
              path: 'knowledge/product/evolution/wisdom/generated/ops.md',
              title: 'Ops',
              excerpt: 'Ops',
              tags: ['ops'],
              score: 0.9,
            },
          ]),
          recordDelivery: vi.fn((input) => ({
            deliveryRecordPath: 'delivery.jsonl',
            refs: input.refs.map((ref: Record<string, unknown>) => ({
              ...ref,
              delivery_id: 'd1',
            })),
          })) as never,
          recordUsage: vi.fn(() => ({ usageUpdated: true, promotionCandidateIds: [] })) as never,
          writeArtifact: vi.fn(() => ({
            absolute_path:
              'active/shared/artifacts/public/shared/report/dot-step-dot/governed-ts/report.md',
            repo_relative_path:
              'active/shared/artifacts/public/shared/report/dot-step-dot/governed-ts/report.md',
            index_path: 'active/shared/artifacts/public/shared/artifacts-index.jsonl',
            scope_kind: 'tenant' as const,
          })) as never,
          audit: vi.fn(),
        },
      }
    );
    expect(goalDriver).toHaveBeenCalledWith(
      expect.objectContaining({
        extraTools: expect.arrayContaining([
          expect.objectContaining({ name: 'dot_read_scoped_file' }),
          expect.objectContaining({ name: 'dot_search_knowledge' }),
          expect.objectContaining({ name: 'dot_write_scoped_deliverable' }),
          expect.objectContaining({ name: 'dot_cite_knowledge_used' }),
        ]),
        executeTool: expect.any(Function),
      })
    );
    expect(rows).toMatchObject([
      {
        work_item_id: 'governed-ts',
        status: 'done',
        summary: expect.stringContaining(
          'active/shared/artifacts/public/shared/report/dot-step-dot/governed-ts/report.md'
        ),
      },
    ]);
    expect(rows[0]?.summary).toContain('cited: 1');
  });

  it('denies task_session tool execution when the real WorkItem lease is revoked mid-turn', async () => {
    const stepRoot = 'active/shared/tmp/dot-executor-step-tests';
    setWorkCoordinationNamespace(`dot-step-lease-${process.pid}`);
    clearWorkCoordinationStore();
    try {
      const created = createWorkItem({
        title: 'Task session lease revocation test',
        description: 'Verify live lease check against real work coordination store',
        status: 'ready',
        context: {},
        metadata: {
          dot_id: 'step-dot',
          action_ref: 'dact-lease-revoked',
          requested_work_shape: 'task_session',
        },
      });

      const writeArtifact = vi.fn();
      const goalDriver = vi.fn(async (opts: Record<string, unknown>) => {
        const executeTool = opts.executeTool as (call: {
          name: string;
          input: Record<string, unknown>;
        }) => Promise<unknown>;
        const live = getWorkItem(created.item_id)!;
        releaseWorkItem({
          itemId: created.item_id,
          leaseId: live.lease_id!,
          actorPeerId: 'dot:step-dot',
          nextStatus: 'ready',
          summary: 'revoked mid-turn',
        });
        await executeTool({
          name: 'dot_write_scoped_deliverable',
          input: { name: 'late.md', content: '# Should Not Write\n' },
        });
        return {
          goalId: 'g',
          finalState: 'complete',
          goal: {},
          turnsRun: 1,
          rewindCount: 0,
          persisted: null,
          finalReport: 'unreachable',
        };
      });

      const rows = await runDotExecutorStep(
        new Date('2026-10-04T10:00:00Z'),
        [
          {
            path: 'dots/step-dot.json',
            charter: {
              ...CHARTER,
              authority: {
                ...CHARTER.authority,
                allowed_execution_shapes: ['task_session', 'pipeline'],
              },
            },
          },
        ],
        {
          rootDir: stepRoot,
          backend: toolBackend,
          goalDriver: goalDriver as never,
          throttle: () => 'normal',
          tokenCapReached: () => false,
          reap: () => ({ expired: [], recovered: [], parked: [], replayed: [] }),
          appendInbox: () => {},
          audit: () => {},
          taskToolDeps: {
            writeArtifact: writeArtifact as never,
            audit: vi.fn(),
          },
        }
      );

      expect(writeArtifact).not.toHaveBeenCalled();
      expect(rows).toMatchObject([
        {
          work_item_id: created.item_id,
          status: 'skipped',
          summary: expect.stringContaining('stale attempt'),
        },
      ]);
    } finally {
      clearWorkCoordinationStore();
      clearWorkCoordinationNamespace();
      safeRmSync(stepRoot, { recursive: true, force: true });
    }
  });

  it('denies task_session tool execution when the real WorkItem lease expires or charter pauses mid-turn', async () => {
    const stepRoot = 'active/shared/tmp/dot-executor-step-tests';
    setWorkCoordinationNamespace(`dot-step-expire-${process.pid}`);
    clearWorkCoordinationStore();
    try {
      const created = createWorkItem({
        title: 'Task session lease expiry test',
        description: 'Verify live lease expiry check against real work coordination store',
        status: 'ready',
        context: {},
        metadata: {
          dot_id: 'step-dot',
          action_ref: 'dact-lease-expired',
          requested_work_shape: 'task_session',
        },
      });

      const writeArtifact = vi.fn();
      const goalDriver = vi.fn(async (opts: Record<string, unknown>) => {
        const executeTool = opts.executeTool as (call: {
          name: string;
          input: Record<string, unknown>;
        }) => Promise<unknown>;
        const expired = expireWorkItemLeases(
          new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()
        );
        expect(expired.some((lease) => lease.item_id === created.item_id)).toBe(true);
        await executeTool({
          name: 'dot_write_scoped_deliverable',
          input: { name: 'expired.md', content: '# Expired Lease\n' },
        });
        return {
          goalId: 'g',
          finalState: 'complete',
          goal: {},
          turnsRun: 1,
          rewindCount: 0,
          persisted: null,
          finalReport: 'unreachable',
        };
      });

      const expiredRows = await runDotExecutorStep(
        new Date('2026-10-04T10:00:00Z'),
        [
          {
            path: 'dots/step-dot.json',
            charter: {
              ...CHARTER,
              authority: {
                ...CHARTER.authority,
                allowed_execution_shapes: ['task_session', 'pipeline'],
              },
            },
          },
        ],
        {
          rootDir: stepRoot,
          backend: toolBackend,
          goalDriver: goalDriver as never,
          throttle: () => 'normal',
          tokenCapReached: () => false,
          reap: () => ({ expired: [], recovered: [], parked: [], replayed: [] }),
          appendInbox: () => {},
          audit: () => {},
          taskToolDeps: {
            writeArtifact: writeArtifact as never,
            audit: vi.fn(),
          },
        }
      );

      expect(writeArtifact).not.toHaveBeenCalled();
      expect(expiredRows).toMatchObject([
        {
          work_item_id: created.item_id,
          status: 'skipped',
          summary: expect.stringContaining('expired or inactive'),
        },
      ]);

      clearWorkCoordinationStore();
      safeMkdir(`${stepRoot}/dots`, { recursive: true });
      const activeCharter: DotCharter = {
        ...CHARTER,
        authority: {
          ...CHARTER.authority,
          allowed_execution_shapes: ['task_session', 'pipeline'],
        },
      };
      safeWriteFile(
        `${stepRoot}/dots/step-dot.json`,
        `${JSON.stringify(activeCharter, null, 2)}\n`
      );
      const charterItem = createWorkItem({
        title: 'Task session charter pause test',
        description: 'Verify persisted charter active/shape re-check',
        status: 'ready',
        context: {},
        metadata: {
          dot_id: 'step-dot',
          action_ref: 'dact-charter-paused',
          requested_work_shape: 'task_session',
        },
      });
      const pauseDriver = vi.fn(async (opts: Record<string, unknown>) => {
        const executeTool = opts.executeTool as (call: {
          name: string;
          input: Record<string, unknown>;
        }) => Promise<unknown>;
        safeWriteFile(
          `${stepRoot}/dots/step-dot.json`,
          `${JSON.stringify({ ...activeCharter, status: 'paused' }, null, 2)}\n`
        );
        await executeTool({
          name: 'dot_write_scoped_deliverable',
          input: { name: 'paused.md', content: '# Charter Paused\n' },
        });
        return {
          goalId: 'g',
          finalState: 'complete',
          goal: {},
          turnsRun: 1,
          rewindCount: 0,
          persisted: null,
          finalReport: 'unreachable',
        };
      });
      const pausedRows = await runDotExecutorStep(
        new Date('2026-10-04T10:00:00Z'),
        [{ path: 'dots/step-dot.json', charter: activeCharter }],
        {
          rootDir: stepRoot,
          backend: toolBackend,
          goalDriver: pauseDriver as never,
          throttle: () => 'normal',
          tokenCapReached: () => false,
          reap: () => ({ expired: [], recovered: [], parked: [], replayed: [] }),
          appendInbox: () => {},
          audit: () => {},
          taskToolDeps: {
            writeArtifact: writeArtifact as never,
            audit: vi.fn(),
          },
        }
      );
      expect(writeArtifact).not.toHaveBeenCalled();
      expect(pausedRows).toMatchObject([
        {
          work_item_id: charterItem.item_id,
          status: 'skipped',
          summary: expect.stringContaining('no longer active for task_session'),
        },
      ]);
    } finally {
      clearWorkCoordinationStore();
      clearWorkCoordinationNamespace();
      safeRmSync(stepRoot, { recursive: true, force: true });
    }
  });

  it('is registered after key-result measurement', () => {
    const ids = DOT_SUPERVISOR_STEPS.map((step) => step.id);
    expect(ids).toContain('dot-executor');
    expect(DOT_SUPERVISOR_STEPS).toContain(DOT_EXECUTOR_SUPERVISOR_STEP);
    if (ids.includes('dot-kr-measure')) {
      expect(ids.indexOf('dot-executor')).toBeGreaterThan(ids.indexOf('dot-kr-measure'));
    }
  });

  it('runs one sweep with real port wiring', async () => {
    const item = {
      item_id: 'w1',
      title: 'Run ok',
      description: 'run',
      status: 'ready',
      version: 1,
      created_at: '2026-10-04T09:00:00Z',
      metadata: {
        dot_id: 'step-dot',
        action_ref: 'dact-1',
        requested_work_shape: 'pipeline',
        pipeline_ref: 'pipelines/ok.json',
      },
    } as unknown as WorkItem;
    const executePipeline = vi.fn(async () => ({ status: 'succeeded' as const, summary: 'ok' }));
    const rows = await runDotExecutorStep(
      new Date('2026-10-04T10:00:00Z'),
      [{ path: 'dots/step-dot.json', charter: CHARTER }],
      {
        rootDir: 'active/shared/tmp/dot-executor-step-tests',
        backend: textBackend,
        executePipeline,
        listItems: () => [item],
        claim: () => ({ item, lease: { lease_id: 'l1' } as never }),
        release: () => ({ item, lease: {} as never }),
        throttle: () => 'normal',
        tokenCapReached: () => false,
        reap: () => ({ expired: [], recovered: [], parked: [], replayed: [] }),
        appendInbox: () => {},
        audit: () => {},
      }
    );
    expect(rows).toMatchObject([{ status: 'done', mode: 'pipeline' }]);
    expect(executePipeline).toHaveBeenCalledTimes(1);
    const { safeRmSync } = await import('@agent/core/secure-io');
    safeRmSync('active/shared/tmp/dot-executor-step-tests', { recursive: true, force: true });
  });
});
