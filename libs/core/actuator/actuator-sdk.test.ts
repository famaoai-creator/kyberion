import { describe, expect, it, vi } from 'vitest';
import {
  actuatorManifestAcceptsPipeline,
  buildSingleOpPipelinePayload,
  defineActuator,
  defineCatalogBackedActuator,
  isActuatorContextPatch,
  CONTEXT_PATCH_BRAND,
  normalizeCatalogDispatchOutput,
  planActuatorDryRun,
  resolveCliActionKind,
  runAdfActuatorPipeline,
  runActuatorPipeline,
  runActuatorStepSequence,
  withCatalogInputContract,
  withPipelineRunSession,
  withRunnerResolvedParams,
} from './actuator-sdk.js';
import { registerOpPreflightListener } from '../pipeline/op-preflight.js';
import { resolveSandboxPolicy } from '../shell/sandbox-policy.js';
import { validateUrl } from '../secure-io.js';

describe('actuator SDK', () => {
  it('derives operation descriptions and returns one result envelope', async () => {
    const actuator = defineActuator({
      id: 'demo-actuator',
      ops: {
        echo: {
          kind: 'transform',
          input_schema: { type: 'object' },
          validateInput: (value: unknown) => {
            if (!value || typeof value !== 'object' || !('text' in value)) {
              throw new Error('text is required');
            }
            return String((value as { text: unknown }).text);
          },
          handler: async (input: string) => input.toUpperCase(),
        },
      },
    });

    expect(actuator.describeOps()).toEqual([
      { op: 'echo', kind: 'transform', input_schema: { type: 'object' } },
    ]);
    await expect(actuator.dispatch('echo', { text: 'hello' })).resolves.toMatchObject({
      ok: true,
      status: 'succeeded',
      output: 'HELLO',
    });
    await expect(actuator.dispatch('missing', {})).resolves.toMatchObject({
      ok: false,
      status: 'failed',
      error: expect.stringContaining('[UNKNOWN_OP]'),
    });
  });

  it('plans capture as always-execute and apply dry-run as validate-only', () => {
    expect(planActuatorDryRun({ kind: 'capture' })).toEqual({
      skipHandler: false,
      mode: 'capture',
    });
    expect(planActuatorDryRun({ kind: 'capture', dryRun: true })).toEqual({
      skipHandler: false,
      mode: 'capture',
    });
    expect(planActuatorDryRun({ kind: 'apply', dryRun: true })).toEqual({
      skipHandler: true,
      mode: 'validate-only',
    });
    expect(planActuatorDryRun({ kind: 'transform', dryRun: true })).toEqual({
      skipHandler: true,
      mode: 'validate-only',
    });
    expect(planActuatorDryRun({ kind: 'control', dryRun: true })).toEqual({
      skipHandler: true,
      mode: 'validate-only',
    });
    expect(planActuatorDryRun({ kind: 'apply' })).toEqual({
      skipHandler: false,
      mode: 'execute',
    });
    expect(resolveCliActionKind({ action: 'get' })).toBe('capture');
    expect(resolveCliActionKind({ action: 'set' })).toBe('apply');
    expect(resolveCliActionKind({ op: 'secret:list' })).toBe('capture');
  });

  it('resolves the wrapped single-op kind from one-step pipeline payloads', () => {
    // Playground/agent try-outs wrap a discovery op into {action:'pipeline',
    // steps:[{type, op, params}]}; the kind lives on the step, so a wrapped
    // capture must resolve to capture for --dry-run to actually run it.
    expect(
      resolveCliActionKind(buildSingleOpPipelinePayload('read', { path: 'a' }, 'capture'))
    ).toBe('capture');
    expect(
      resolveCliActionKind(
        buildSingleOpPipelinePayload('write', { path: 'a', content: 'x' }, 'apply')
      )
    ).toBe('apply');
    // Multi-step pipelines have no single kind — keep the conservative default.
    expect(
      resolveCliActionKind({
        action: 'pipeline',
        steps: [
          { type: 'capture', op: 'read', params: {} },
          { type: 'apply', op: 'write', params: {} },
        ],
      })
    ).toBe('apply');
    expect(resolveCliActionKind({ action: 'pipeline', steps: [] })).toBe('apply');
  });

  it('wraps a discovery-only single op into the runtime one-step pipeline shape', () => {
    expect(buildSingleOpPipelinePayload('read', { path: 'a' }, 'capture')).toEqual({
      action: 'pipeline',
      op: 'pipeline',
      steps: [{ type: 'capture', op: 'read', params: { path: 'a' } }],
      context: {},
      options: {},
    });
    expect(buildSingleOpPipelinePayload('read', {}, 'bogus')).toMatchObject({
      steps: [{ type: 'capture', op: 'read' }],
    });
    expect(actuatorManifestAcceptsPipeline({ capabilities: [{ op: 'pipeline' }] })).toBe(true);
    expect(actuatorManifestAcceptsPipeline({ capabilities: [{ op: 'get' }] })).toBe(false);
  });

  it('skips apply handlers on dry-run after validating input', async () => {
    const handler = vi.fn(() => 'mutated');
    const actuator = defineActuator({
      id: 'dry-run-demo',
      ops: {
        write: {
          kind: 'apply',
          validateInput: (value: unknown) => {
            if (!value || typeof value !== 'object' || !('name' in value)) {
              throw new Error('name is required');
            }
            return value;
          },
          handler,
        },
        peek: {
          kind: 'capture',
          handler: () => 'peeked',
        },
        reshape: {
          kind: 'transform',
          handler: () => 'transformed',
        },
        steer: {
          kind: 'control',
          handler: () => 'controlled',
        },
      },
    });

    await expect(actuator.dispatch('write', {}, { dryRun: true })).resolves.toMatchObject({
      ok: false,
      error: 'name is required',
    });
    await expect(
      actuator.dispatch('write', { name: 'ok' }, { dryRun: true })
    ).resolves.toMatchObject({
      ok: true,
      output: { dry_run: true, mode: 'validate-only', kind: 'apply', validated: true },
    });
    expect(handler).not.toHaveBeenCalled();
    await expect(actuator.dispatch('peek', {}, { dryRun: true })).resolves.toMatchObject({
      ok: true,
      output: 'peeked',
    });
    await expect(actuator.dispatch('reshape', {}, { dryRun: true })).resolves.toMatchObject({
      ok: true,
      output: { dry_run: true, mode: 'validate-only', kind: 'transform', validated: true },
    });
    await expect(actuator.dispatch('steer', {}, { dryRun: true })).resolves.toMatchObject({
      ok: true,
      output: { dry_run: true, mode: 'validate-only', kind: 'control', validated: true },
    });
  });

  it('converts input validation and handler errors into the same envelope', async () => {
    const actuator = defineActuator({
      id: 'demo-actuator',
      ops: {
        fail: {
          kind: 'apply',
          validateInput: () => {
            throw new Error('invalid input');
          },
          handler: () => 'unreachable',
        },
      },
    });
    await expect(actuator.dispatch('fail', {})).resolves.toEqual({
      ok: false,
      status: 'failed',
      actuator_id: 'demo-actuator',
      op: 'fail',
      error: 'invalid input',
    });
  });

  it('forwards the out-of-band run session over a context a step overwrote', async () => {
    const seen: Array<{ session_id?: string; options?: Record<string, unknown> }> = [];
    const actuator = defineCatalogBackedActuator({
      id: 'session-demo',
      describeOps: () => [{ op: 'touch', kind: 'apply' }],
      handleAction: (input) => {
        seen.push(input);
        return { status: 'ok' };
      },
    });
    const pipeline = { session_id: 'authored', options: { nested: { flag: false } } };
    await withPipelineRunSession(pipeline, () =>
      actuator.dispatch(
        'touch',
        {},
        { __pipeline_session_id: 'exported', __pipeline_options: { nested: { flag: true } } }
      )
    );
    expect(seen[0]).toMatchObject({
      session_id: 'authored',
      options: { nested: { flag: false } },
    });
    // The handler gets a copy: neither the frozen run session nor the file's
    // object can be changed through it.
    (seen[0].options!.nested as { flag: boolean }).flag = true;
    expect(pipeline.options.nested.flag).toBe(false);
    // Outside a runner the caller's context is the caller's own input.
    await actuator.dispatch('touch', {}, { __pipeline_session_id: 'direct' });
    expect(seen[1]).toMatchObject({ session_id: 'direct' });
  });

  it('enforces authored catalog schemas before dispatching the legacy handler', async () => {
    const seen: unknown[] = [];
    const actuator = defineCatalogBackedActuator({
      id: 'catalog-demo',
      describeOps: () => [
        {
          op: 'create',
          kind: 'apply',
          input_schema: {
            type: 'object',
            properties: { name: { type: 'string' } },
            required: ['name'],
            additionalProperties: false,
          },
        },
      ],
      handleAction: (input) => {
        seen.push(input);
        return { status: 'ok' };
      },
    });

    await expect(actuator.dispatch('create', {})).resolves.toMatchObject({
      ok: false,
      error: "Invalid input for catalog-demo:create: / must have required property 'name'",
    });
    await expect(actuator.dispatch('create', { name: 'demo' })).resolves.toMatchObject({
      ok: true,
      output: { status: 'ok' },
    });
    await expect(
      actuator.dispatch('create', {
        name: 'demo',
        _facets: undefined,
        _reasoning_policy: undefined,
        _step_id: 'create',
      })
    ).resolves.toMatchObject({ ok: true });
    expect(seen).toHaveLength(2);
  });

  it('hands single-action handlers their declared input shape instead of a pipeline envelope', async () => {
    const seen: unknown[] = [];
    const describeOps = () => [{ op: 'ensure_dir', kind: 'apply' as const }];
    const handleAction = (input: unknown) => {
      seen.push(input);
      return (input as { action?: string }).action === 'ensure_dir'
        ? { status: 'ensured' }
        : { status: 'failed', results: [{ status: 'failed', error: 'Unsupported: pipeline' }] };
    };

    const pipelineShaped = defineCatalogBackedActuator({
      id: 'action-demo',
      describeOps,
      handleAction,
    });
    await expect(pipelineShaped.dispatch('ensure_dir', { dir: 'x' })).resolves.toMatchObject({
      ok: false,
      error: 'Unsupported: pipeline',
    });

    const actionShaped = defineCatalogBackedActuator({
      id: 'action-demo',
      describeOps,
      handleAction,
      actionInput: (op, params) => ({ action: op, params }),
    });
    await expect(
      actionShaped.dispatch('ensure_dir', { dir: 'x', _step_id: 'step-1' })
    ).resolves.toMatchObject({ ok: true, output: { status: 'ensured' } });
    // Runner step metadata is not forwarded into the action params.
    expect(seen.at(-1)).toEqual({ action: 'ensure_dir', params: { dir: 'x' } });
  });

  it('keeps the error of a single-action handler that fails without a results array', async () => {
    const actuator = defineCatalogBackedActuator({
      id: 'action-error-demo',
      describeOps: () => [{ op: 'ensure_dir', kind: 'apply' as const }],
      handleAction: () => ({ status: 'failed', error: 'dir outside governed root' }),
      actionInput: (op, params) => ({ action: op, params }),
    });
    await expect(actuator.dispatch('ensure_dir', { dir: '/etc' })).resolves.toMatchObject({
      ok: false,
      error: 'dir outside governed root',
    });
  });

  it('enforces the authored catalog contract for migrated runtime pipeline operations', async () => {
    const actuator = defineCatalogBackedActuator({
      id: 'media-actuator',
      describeOps: () => [
        withCatalogInputContract('media', 'apply_pattern', 'apply', {
          op: 'apply_pattern',
          kind: 'apply' as const,
          input_schema: {
            type: 'object',
            required: ['ref'],
            properties: { ref: { type: 'string' } },
            additionalProperties: false,
          },
        }),
      ],
      handleAction: (input) => ({ status: 'ok', input }),
    });

    await expect(actuator.dispatch('apply_pattern', { legacy_ref: '@e1' })).resolves.toMatchObject({
      ok: false,
    });
    await expect(actuator.dispatch('apply_pattern', { ref: '@e1' })).resolves.toMatchObject({
      ok: true,
      output: { status: 'ok' },
    });
  });

  it('resolves typed pipeline placeholders before runtime validation', async () => {
    const seen: unknown[] = [];
    const actuator = defineCatalogBackedActuator({
      id: 'placeholder-demo-actuator',
      describeOps: () => [
        {
          op: 'approve',
          kind: 'apply' as const,
          input_schema: {
            type: 'object',
            required: ['approved', 'occurred_at'],
            properties: {
              approved: { type: 'boolean' },
              occurred_at: { type: 'string', format: 'date-time' },
            },
            additionalProperties: false,
          },
        },
      ],
      handleAction: (input) => {
        seen.push(input);
        return { status: 'ok', input };
      },
    });

    const input = {
      approved: '{{approval_result}}',
      occurred_at: '{{run_timestamp}}',
    };
    await expect(actuator.dispatch('approve', input)).resolves.toMatchObject({
      ok: true,
      output: {
        status: 'ok',
        input: {
          steps: [{ type: 'apply', op: 'approve', params: input }],
        },
      },
    });
    expect((seen[0] as { steps: Array<{ params: unknown }> }).steps[0]?.params).toBe(input);
  });

  it('runs domain steps through one ordered preflight and context boundary', async () => {
    const observed: string[] = [];
    const unregister = registerOpPreflightListener({
      id: 'test:actuator-sdk-pipeline-repair',
      order: -100,
      run: (call, input) => {
        observed.push(`${call.op}:${String(input.value)}`);
        return { repaired_input: { value: `${String(input.value)}-repaired` } };
      },
    });
    try {
      const result = await runActuatorPipeline({
        actuatorId: 'demo',
        steps: [
          { op: 'first', params: { value: 'one' } },
          { op: 'second', params: { value: '{{previous}}' } },
        ],
        context: {},
        resolveParams: (params, context) => ({
          ...params,
          value: params.value === '{{previous}}' ? context.previous : params.value,
        }),
        execute: async (op, params, context) => ({
          ...context,
          previous: `${op}:${String(params.value)}`,
        }),
      });
      expect(observed).toEqual(['demo:first:one', 'demo:second:first:one-repaired']);
      expect(result).toEqual({ previous: 'second:first:one-repaired-repaired' });
    } finally {
      unregister();
    }
  });

  it('enforces in-process pipeline bounds before admitting the next handler', async () => {
    const execute = vi.fn(async (_op: string, context: Record<string, unknown>) => context);

    await expect(
      runActuatorPipeline({
        actuatorId: 'bounded',
        steps: [
          { op: 'first', params: {} },
          { op: 'second', params: {} },
        ],
        context: {},
        maxSteps: 1,
        execute,
      })
    ).rejects.toThrow('[SAFETY_LIMIT] Exceeded maximum pipeline steps (1)');
    expect(execute).toHaveBeenCalledTimes(1);

    await expect(
      runActuatorPipeline({
        actuatorId: 'timed',
        steps: [{ op: 'never-admitted', params: {} }],
        context: {},
        timeoutMs: -1,
        execute,
      })
    ).rejects.toThrow('[SAFETY_LIMIT] Pipeline execution timed out (-1ms)');
  });

  it('exposes the shared ADF engine controls without changing its result envelope', async () => {
    const steps = [
      { type: 'transform' as const, op: 'uppercase', params: { value: 'hello' } },
      { type: 'apply' as const, op: 'store', params: {} },
    ];
    const observed: string[] = [];
    const result = await runAdfActuatorPipeline({
      actuatorId: 'demo-adf',
      steps,
      context: {},
      options: {
        stepGate: async (step) => {
          observed.push(step.op);
        },
      },
      handlers: {
        capture: async (_op, _params, context) => context,
        transform: async (_op, params, context) => ({
          ...context,
          value: String(params.value).toUpperCase(),
        }),
        apply: async (_op, _params, context) => ({
          ...context,
          stored: context.value,
        }),
      },
    });

    expect(result).toMatchObject({
      status: 'succeeded',
      results: [
        { op: 'uppercase', status: 'success' },
        { op: 'store', status: 'success' },
      ],
      context: { value: 'HELLO', stored: 'HELLO' },
      total_steps: 2,
    });
    expect(observed).toEqual(['uppercase', 'store']);
  });

  it('never resolves a runner-resolved leaf step a second time', async () => {
    // The runner already resolved `text`; the page returned the literal
    // "{{secret_var}}". The actuator receives the runner context (with the
    // secret) and must not turn page text into the secret.
    const run = () =>
      runAdfActuatorPipeline({
        actuatorId: 'demo-browser',
        steps: [{ type: 'apply' as const, op: 'fill', params: { text: '{{secret_var}}' } }],
        context: { secret_var: 'S3CRET' } as Record<string, unknown>,
        honorRunnerResolvedParams: true,
        handlers: {
          capture: async (_op, _params, context) => context,
          transform: async (_op, _params, context) => context,
          apply: async (_op, params, context, resolve) => ({
            ...context,
            typed: params.text,
            typed_again: resolve(params.text),
          }),
        },
      });
    const resolvedByRunner = await withRunnerResolvedParams(run);
    expect(resolvedByRunner.context).toMatchObject({
      typed: '{{secret_var}}',
      typed_again: '{{secret_var}}',
    });
    // Outside a runner dispatch (direct actuator pipelines) templates still resolve.
    expect((await run()).context).toMatchObject({ typed_again: 'S3CRET' });
  });

  it('does not execute a step when shared preflight blocks it', async () => {
    const execute = vi.fn();
    const unregister = registerOpPreflightListener({
      id: 'test:actuator-sdk-pipeline-block',
      order: -100,
      run: () => ({ decision: 'block', reason: 'blocked by test policy' }),
    });
    try {
      await expect(
        runActuatorPipeline({
          actuatorId: 'demo',
          steps: [{ op: 'blocked', params: {} }],
          context: {},
          execute,
        })
      ).rejects.toThrow('[OP_PREFLIGHT_BLOCK] blocked by test policy');
      expect(execute).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it('applies the resolved sandbox policy to non-ADF domain handlers too', async () => {
    const policy = resolveSandboxPolicy({
      provider: 'codex',
      mode: 'workspace-write',
      networkAccess: false,
    });
    await expect(
      runActuatorPipeline({
        actuatorId: 'demo',
        steps: [{ op: 'network', params: {} }],
        context: {},
        sandboxPolicy: policy,
        execute: async () => {
          validateUrl('https://example.com');
          return {};
        },
      })
    ).rejects.toThrow('SANDBOX_NETWORK_DENIED');
  });

  it('honors approval metadata and fails closed without a trusted grant', async () => {
    const execute = vi.fn();
    await expect(
      runActuatorPipeline({
        actuatorId: 'demo',
        steps: [{ op: 'mutate', params: { _approval_required: true } }],
        context: {},
        execute,
      })
    ).rejects.toThrow('[OP_PREFLIGHT_ASK]');
    expect(execute).not.toHaveBeenCalled();

    const result = await runActuatorPipeline({
      actuatorId: 'demo',
      steps: [{ op: 'mutate', params: { value: 'approved', _approval_required: true } }],
      context: {},
      approvalGranted: () => true,
      hasHuman: true,
      execute: async (_op, params) => ({ result: params.value }),
    });
    expect(result).toEqual({ result: 'approved' });
  });

  it('shares ordered sequence accounting and stops after the first failed step', async () => {
    const executed: string[] = [];
    const errors: string[] = [];
    const result = await runActuatorStepSequence({
      actuatorId: 'demo',
      steps: [
        { op: 'first', params: {} },
        { op: 'second', params: {} },
        { op: 'unreached', params: {} },
      ],
      context: { count: 0 },
      onStepError: (step, error) => {
        errors.push(`${step.op}:${error instanceof Error ? error.message : String(error)}`);
      },
      execute: async (op, _params, context) => {
        executed.push(op);
        if (op === 'second') throw new Error('second failed');
        return { count: context.count + 1 };
      },
    });

    expect(result).toEqual({
      status: 'failed',
      results: [
        { op: 'first', status: 'success' },
        { op: 'second', status: 'failed', error: 'second failed' },
      ],
      context: { count: 1 },
    });
    expect(executed).toEqual(['first', 'second']);
    expect(errors).toEqual(['second:second failed']);
  });

  it('rejects a sequence that exceeds its declared step budget', async () => {
    await expect(
      runActuatorStepSequence({
        actuatorId: 'demo',
        steps: [
          { op: 'first', params: {} },
          { op: 'second', params: {} },
        ],
        context: {},
        maxSteps: 1,
        execute: async (_op, context) => context,
      })
    ).rejects.toThrow('[SAFETY_LIMIT] Exceeded maximum pipeline steps (1)');

    await expect(
      runActuatorStepSequence({
        actuatorId: 'demo',
        steps: [{ op: 'timed', params: {} }],
        context: {},
        timeoutMs: -1,
        execute: async (_op, context) => context,
      })
    ).rejects.toThrow('[SAFETY_LIMIT] Pipeline execution timed out (-1ms)');
  });

  it('normalizes catalog run envelopes into channel values or context patches', () => {
    const envelope = {
      status: 'succeeded',
      results: [{ op: 'json_query', status: 'success' }],
      context: { seed: 1, got: 'accepted', last_transform: 'accepted' },
      total_steps: 1,
    };
    expect(normalizeCatalogDispatchOutput(envelope, 'transform', { export_as: 'got' })).toBe(
      'accepted'
    );
    expect(normalizeCatalogDispatchOutput(envelope, 'transform', {})).toBe('accepted');
    const patch = normalizeCatalogDispatchOutput(
      {
        status: 'succeeded',
        results: [],
        context: { exists: true },
        total_steps: 1,
      },
      'capture',
      {}
    );
    expect(isActuatorContextPatch(patch)).toBe(true);
    expect(patch).toMatchObject({
      [CONTEXT_PATCH_BRAND]: true,
      exists: true,
    });
    expect(normalizeCatalogDispatchOutput({ op: 'log', output: 'x' }, 'capture', {})).toEqual({
      op: 'log',
      output: 'x',
    });
  });

  it('collapses exact legacy context echoes without double-wrapping export channels', () => {
    const context = { seed: 1, nested: { flag: true } };
    const payload = { weeklyPath: '/active/shared/tmp/weekly.md' };
    const echoed = { ...context, weekly_face: payload };

    expect(
      normalizeCatalogDispatchOutput(echoed, 'apply', { export_as: 'weekly_face' }, context)
    ).toBe(payload);

    const defaultEcho = { ...context, working_memory_result: payload };
    const patch = normalizeCatalogDispatchOutput(defaultEcho, 'apply', {}, context);
    expect(isActuatorContextPatch(patch)).toBe(true);
    expect(patch).toMatchObject({ working_memory_result: payload });
    expect(patch).not.toHaveProperty('seed');
    expect(patch).not.toHaveProperty('nested');

    const overwritten = { ...context, weekly_face: payload };
    expect(
      normalizeCatalogDispatchOutput(
        overwritten,
        'apply',
        { export_as: 'weekly_face' },
        {
          ...context,
          weekly_face: 'stale',
        }
      )
    ).toBe(payload);
  });

  it('does not mistake ordinary payloads for context echoes', () => {
    const context = { seed: 1, nested: { flag: true } };
    const payload = { status: 'success', weekly_face: 'secret-value' };
    expect(
      normalizeCatalogDispatchOutput(payload, 'apply', { export_as: 'weekly_face' }, context)
    ).toBe(payload);
    expect(
      normalizeCatalogDispatchOutput({ weekly_face: 'ambiguous' }, 'apply', {
        export_as: 'weekly_face',
      })
    ).toEqual({ weekly_face: 'ambiguous' });
  });

  it('strips run envelopes from defineCatalogBackedActuator dispatch output', async () => {
    const actuator = defineCatalogBackedActuator({
      id: 'envelope-demo',
      describeOps: () => [{ op: 'probe', kind: 'capture' as const }],
      handleAction: () => ({
        status: 'succeeded',
        results: [{ op: 'probe', status: 'success' }],
        context: { last_capture: { ok: true }, noise: 1 },
        total_steps: 1,
      }),
    });
    await expect(actuator.dispatch('probe', {})).resolves.toMatchObject({
      ok: true,
      output: { ok: true },
    });

    const adHoc = defineCatalogBackedActuator({
      id: 'adhoc-demo',
      describeOps: () => [{ op: 'exists', kind: 'capture' as const }],
      handleAction: () => ({
        status: 'succeeded',
        results: [],
        context: { exists: true },
        total_steps: 1,
      }),
    });
    const adHocResult = await adHoc.dispatch('exists', {});
    expect(adHocResult.ok).toBe(true);
    expect(isActuatorContextPatch(adHocResult.output)).toBe(true);
  });
});
