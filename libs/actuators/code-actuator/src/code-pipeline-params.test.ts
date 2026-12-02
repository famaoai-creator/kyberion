/**
 * Op params of the code pipeline are parsed from `unknown`: inputs that used
 * to crash, write garbage, or reach a command line unchecked are rejected
 * with a diagnostic, and valid input keeps working.
 */
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  runGovernedCommand: vi.fn(() => ({
    stdout: '{"results":[],"errors":[]}',
    stderr: '',
    status: 0,
  })),
}));

vi.mock('@agent/core/command-runner', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  runGovernedCommand: mocks.runGovernedCommand,
}));

import { executePipeline } from './code-pipeline-helpers.js';

type Steps = Parameters<typeof executePipeline>[0];

async function run(steps: unknown[], context: Record<string, unknown> = {}) {
  return executePipeline(steps as Steps, context);
}

describe('code pipeline op params', () => {
  it('json_update still sets plain fields', async () => {
    const result = await run(
      [
        {
          type: 'transform',
          op: 'json_update',
          params: { updates: [{ key: 'version', value: '2.0.0' }], export_as: 'out' },
        },
      ],
      { last_capture: '{"version":"1.0.0"}' }
    );
    expect(result.status).toBe('succeeded');
    expect(JSON.parse(String(result.context.out))).toEqual({ version: '2.0.0' });
  });

  it('json_update refuses a __proto__ key instead of rewriting the prototype', async () => {
    const result = await run(
      [
        {
          type: 'transform',
          op: 'json_update',
          params: { updates: [{ key: '__proto__', value: { polluted: true } }] },
        },
      ],
      { last_capture: '{}' }
    );
    expect(result.status).toBe('failed');
    expect(JSON.stringify(result.results)).toContain('would rewrite the object prototype');
  });

  it('json_update rejects a non-list updates param instead of crashing', async () => {
    const result = await run(
      [{ type: 'transform', op: 'json_update', params: { updates: { key: 'a' } } }],
      { last_capture: '{}' }
    );
    expect(result.status).toBe('failed');
    expect(JSON.stringify(result.results)).toContain('updates must be a list');
  });

  it('semgrep_scan refuses a config that would be read as another flag', async () => {
    mocks.runGovernedCommand.mockClear();
    const result = await run([
      {
        type: 'capture',
        op: 'semgrep_scan',
        params: { target_dir: 'libs/actuators/code-actuator', config: '--output=/tmp/x' },
      },
    ]);
    expect(result.status).toBe('failed');
    expect(mocks.runGovernedCommand).not.toHaveBeenCalled();
  });

  it('semgrep_scan refuses a rules file outside the repository', async () => {
    mocks.runGovernedCommand.mockClear();
    const result = await run([
      {
        type: 'capture',
        op: 'semgrep_scan',
        params: { target_dir: 'libs/actuators/code-actuator', config: '../../outside/rules.yml' },
      },
    ]);
    expect(result.status).toBe('failed');
    expect(mocks.runGovernedCommand).not.toHaveBeenCalled();
  });

  it('semgrep_scan keeps registry configs', async () => {
    mocks.runGovernedCommand.mockClear();
    const result = await run([
      {
        type: 'capture',
        op: 'semgrep_scan',
        params: { target_dir: 'libs/actuators/code-actuator', config: 'p/typescript' },
      },
    ]);
    expect(result.status).toBe('succeeded');
    expect(mocks.runGovernedCommand).toHaveBeenCalledWith(
      'semgrep',
      expect.arrayContaining(['--config', 'p/typescript']),
      expect.anything()
    );
  });

  it('if rejects a then branch that is not a step list', async () => {
    const result = await run([{ type: 'control', op: 'if', params: { then: 'not-steps' } }]);
    expect(result.status).toBe('failed');
    expect(JSON.stringify(result.results)).toContain('then must be a list of steps');
  });

  it('rejects a non-text export_as', async () => {
    const result = await run([
      { type: 'capture', op: 'discover_skills', params: { export_as: ['x'] } },
    ]);
    expect(result.status).toBe('failed');
    expect(JSON.stringify(result.results)).toContain('export_as must be a context key string');
  });
});
