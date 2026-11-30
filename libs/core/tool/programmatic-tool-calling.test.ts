import { describe, expect, it, vi } from 'vitest';
import {
  executeProgrammaticToolCall,
  normalizeProgrammaticRpcRequest,
  normalizeProgrammaticRunnerOutput,
  resolveProgrammaticToolGrant,
} from './programmatic-tool-calling.js';
import { pathResolver } from '../path-resolver.js';
import { pathToFileURL } from 'node:url';

function sourceRunner() {
  return {
    command: process.execPath,
    args: [
      '--import',
      pathToFileURL(pathResolver.rootResolve('scripts/ts-loader.mjs')).href,
      pathResolver.rootResolve('scripts/programmatic_tool_runner.ts'),
    ],
    cwd: pathResolver.rootDir(),
  };
}

describe('programmatic-tool-calling', () => {
  it('rejects malformed RPC and runner envelopes before dispatch', () => {
    expect(() => normalizeProgrammaticRpcRequest([])).toThrow('[PTC_RPC] request must be');
    expect(() =>
      normalizeProgrammaticRpcRequest({
        token: 't',
        id: 'r1',
        method: 'call_op',
        op: 'system:read_file',
        params: [],
      })
    ).toThrow('params must be an object');
    expect(() => normalizeProgrammaticRunnerOutput({ ok: 'true' })).toThrow(
      'output.ok must be boolean'
    );
    expect(normalizeProgrammaticRunnerOutput({ ok: true, stdout: 'done', calls: 1 })).toEqual({
      ok: true,
      stdout: 'done',
      calls: 1,
    });
  });

  it('enforces sandbox allowlist ∩ session grant', () => {
    expect(
      resolveProgrammaticToolGrant(
        ['system:read_file', 'system:write_file', 'system:read_json'],
        ['system:read_file', 'system:write_file']
      )
    ).toEqual(['system:read_file']);
    expect(resolveProgrammaticToolGrant(['system:read_file'], [])).toEqual([]);
  });

  it('returns stdout only while intermediate typed-op results stay in the child', async () => {
    const events: Array<{ op: string; status: string }> = [];
    const result = await executeProgrammaticToolCall({
      runner: sourceRunner(),
      request: {
        code: `
          const first = await callOp('system:read_file', { path: 'first' });
          const second = await callOp('system:read_file', { path: first.path });
          console.log(JSON.stringify({ final: second.value }));
        `,
        allowed_ops: ['system:read_file'],
        granted_ops: ['system:read_file'],
      },
      invoke: async ({ params }) => ({ path: String(params.path), value: 'typed-result' }),
      on_call: (event) => events.push({ op: event.op, status: event.status }),
    });

    expect(result.stdout).toBe('{"final":"typed-result"}');
    expect(result.calls).toBe(2);
    expect(events).toEqual([
      { op: 'system:read_file', status: 'allowed' },
      { op: 'system:read_file', status: 'succeeded' },
      { op: 'system:read_file', status: 'allowed' },
      { op: 'system:read_file', status: 'succeeded' },
    ]);
  });

  it('cancels the child before it can issue another operation', async () => {
    const controller = new AbortController();
    const reason = new Error('tool runner authority revoked');
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<string>();
    const invoke = vi.fn(async () => {
      started.resolve();
      return finish.promise;
    });
    const ended = vi.fn();
    const run = executeProgrammaticToolCall({
      runner: sourceRunner(),
      signal: controller.signal,
      request: {
        code: `
          await callOp('system:read_file', { path: 'first' });
          await callOp('system:read_file', { path: 'second' });
        `,
        allowed_ops: ['system:read_file'],
        granted_ops: ['system:read_file'],
      },
      invoke,
    }).finally(ended);
    const rejected = expect(run).rejects.toBe(reason);
    await started.promise;
    controller.abort(reason);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(ended).not.toHaveBeenCalled();
    finish.resolve('late result');
    await rejected;
    expect(invoke).toHaveBeenCalledOnce();
  });

  it('rejects out-of-intersection calls before invoking the typed-op callback', async () => {
    let invoked = false;
    await expect(
      executeProgrammaticToolCall({
        runner: sourceRunner(),
        request: {
          code: `await callOp('system:write_file', { path: 'x', content: 'no' });`,
          allowed_ops: ['system:write_file'],
          granted_ops: ['system:write_file'],
        },
        invoke: async () => {
          invoked = true;
          return null;
        },
      })
    ).rejects.toThrow(/allowed_ops ∩ granted_ops is empty/);
    expect(invoked).toBe(false);
  });

  it('records a denied call at the parent policy gate', async () => {
    const events: Array<{ op: string; status: string }> = [];
    await expect(
      executeProgrammaticToolCall({
        runner: sourceRunner(),
        request: {
          code: `await callOp('system:write_file', { path: 'x', content: 'no' });`,
          allowed_ops: ['system:read_file'],
          granted_ops: ['system:read_file'],
        },
        invoke: async () => {
          throw new Error('must not invoke denied op');
        },
        on_call: (event) => events.push({ op: event.op, status: event.status }),
      })
    ).rejects.toThrow(/outside allowed_ops/);
    expect(events).toEqual([{ op: 'system:write_file', status: 'denied' }]);
  });

  it('reports repeat advice without exposing raw arguments', async () => {
    const repeats: Array<{ repeat_count: number; advice?: string }> = [];
    const events: Array<{ status: string; repeat_count?: number }> = [];
    await expect(
      executeProgrammaticToolCall({
        runner: sourceRunner(),
        request: {
          code: `
            await callOp('system:read_file', { path: 'secret/path', content: 'hidden' });
            await callOp('system:read_file', { path: 'secret/path', content: 'hidden' });
            await callOp('system:read_file', { path: 'secret/path', content: 'hidden' });
          `,
          allowed_ops: ['system:read_file'],
          granted_ops: ['system:read_file'],
        },
        invoke: async () => null,
        on_repeat: (observation) =>
          repeats.push({ repeat_count: observation.repeat_count, advice: observation.advice }),
        on_call: (event) => events.push({ status: event.status, repeat_count: event.repeat_count }),
      })
    ).resolves.toMatchObject({ calls: 3 });
    expect(repeats).toHaveLength(1);
    expect(repeats[0]?.repeat_count).toBe(3);
    expect(repeats[0]?.advice).not.toContain('secret/path');
    expect(events.map((event) => event.repeat_count)).toEqual([1, 1, 2, 2, 3, 3]);
  });

  it('stops at the call limit and reports the bounded failure', async () => {
    await expect(
      executeProgrammaticToolCall({
        runner: sourceRunner(),
        request: {
          code: `
            await callOp('system:read_file', {});
            await callOp('system:read_file', {});
            await callOp('system:read_file', {});
          `,
          allowed_ops: ['system:read_file'],
          granted_ops: ['system:read_file'],
          max_calls: 2,
        },
        invoke: async () => null,
      })
    ).rejects.toThrow(/call limit exceeded/);
  });

  it('stops a slow typed-op call at the timeout boundary', async () => {
    await expect(
      executeProgrammaticToolCall({
        runner: sourceRunner(),
        request: {
          code: `await callOp('system:read_file', {});`,
          allowed_ops: ['system:read_file'],
          granted_ops: ['system:read_file'],
          timeout_ms: 25,
        },
        invoke: async () => new Promise((resolve) => setTimeout(() => resolve('late'), 100)),
      })
    ).rejects.toThrow(/op timeout|script timeout/);
  });
});
