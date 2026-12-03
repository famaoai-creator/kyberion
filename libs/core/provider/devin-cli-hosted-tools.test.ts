import { describe, expect, it } from 'vitest';
import { safeExecResult, safeMkdir, safeRmSync, safeWriteFile } from '../secure-io.js';
import { rootDir } from '../path-resolver.js';
import * as path from 'node:path';
import {
  buildDevinHostedToolGuardSource,
  buildDevinHostedToolHooksConfig,
  buildDevinHostedToolInvokeArgv,
  devinHostedToolName,
  parseDevinDiscoveryTranscript,
  parseDevinHostedToolName,
  parseDevinHostedToolTranscript,
  parseDevinMcpList,
} from './devin-cli-hosted-tools.js';

const args = { channel_id: 'C000', limit: 1 };

function atifExport(calls: Array<{ fn: string; args: unknown; result?: unknown }>): string {
  const steps = calls.map((call, index) => ({
    source: 'agent',
    tool_calls: [
      {
        tool_call_id: `call_${index}`,
        function_name: call.fn,
        arguments: call.args,
      },
    ],
    observation: { results: [{ source_call_id: `call_${index}`, content: call.result }] },
  }));
  return JSON.stringify({ steps });
}

function runGuard(
  spec: Parameters<typeof buildDevinHostedToolGuardSource>[0],
  stdin: unknown
): {
  code: number;
  stderr: string;
} {
  const dir = path.join(
    rootDir(),
    'active',
    'shared',
    'tmp',
    'vitest-devin-hosted-tools',
    `run-${process.pid}-${Math.random().toString(36).slice(2)}`
  );
  try {
    const guardPath = path.join(dir, 'guard.mjs');
    safeMkdir(dir, { recursive: true });
    safeWriteFile(guardPath, buildDevinHostedToolGuardSource(spec));
    const result = safeExecResult('node', [guardPath], { input: JSON.stringify(stdin) });
    return { code: result.status ?? -1, stderr: result.stderr };
  } finally {
    safeRmSync(dir, { recursive: true, force: true });
  }
}

describe('devin-cli hosted tools', () => {
  it('parses mcp list output and namespaced tool names', () => {
    expect(
      parseDevinMcpList('Configured MCP servers\n\n  • probe\n    Command: node x\n  • slack\n')
    ).toEqual(['probe', 'slack']);
    expect(parseDevinHostedToolName('mcp__devin_slack__slack_read_channel')).toEqual({
      server: 'slack',
      tool: 'slack_read_channel',
    });
    expect(devinHostedToolName('slack', 'slack_read_channel')).toBe(
      'mcp__devin_slack__slack_read_channel'
    );
    expect(() => parseDevinHostedToolName('mcp__cursor_slack__x')).toThrow(/invalid_name/);
    for (const bad of ['mcp__devin_', 'mcp__devin___x', 'mcp__devin_slack__'])
      expect(() => parseDevinHostedToolName(bad)).toThrow(/invalid_name/);
    // Linear: a long adversarial name is rejected at once (CodeQL js/polynomial-redos).
    const started = Date.now();
    expect(() => parseDevinHostedToolName(`mcp__devin_0${'__0'.repeat(50_000)}!`)).toThrow(
      /invalid_name/
    );
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('guard admits exactly the registered call with verbatim args', () => {
    const spec = { servers: ['probe'], call: { server: 'probe', tool: 'echo_text', args } };
    expect(
      runGuard(spec, { tool_name: 'mcp__probe__echo_text', tool_input: { ...args } }).code
    ).toBe(0);
    // Key order does not matter (canonical comparison).
    expect(
      runGuard(spec, {
        tool_name: 'mcp__probe__echo_text',
        tool_input: { limit: 1, channel_id: 'C000' },
      }).code
    ).toBe(0);
    expect(
      runGuard(spec, { tool_name: 'mcp_list_tools', tool_input: { server_name: 'probe' } }).code
    ).toBe(0);
  });

  it('guard blocks other tools, other args and other servers', () => {
    const spec = { servers: ['probe'], call: { server: 'probe', tool: 'echo_text', args } };
    const blocked = [
      { tool_name: 'exec', tool_input: { command: 'echo hi' } },
      { tool_name: 'write', tool_input: { file_path: '/tmp/x' } },
      { tool_name: 'mcp__probe__echo_text', tool_input: { ...args, limit: 2 } },
      { tool_name: 'mcp__probe__echo_text', tool_input: {} },
      { tool_name: 'mcp__probe__other_tool', tool_input: { ...args } },
      { tool_name: 'mcp__other__echo_text', tool_input: { ...args } },
      { tool_name: 'mcp_list_tools', tool_input: { server_name: 'other' } },
    ];
    for (const input of blocked) {
      const result = runGuard(spec, input);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('blocked by devin hosted-tool guard');
    }
  });

  it('guard without a call spec admits only introspection (discovery mode)', () => {
    const spec = { servers: ['a', 'b'] };
    expect(
      runGuard(spec, { tool_name: 'mcp_list_tools', tool_input: { server_name: 'a' } }).code
    ).toBe(0);
    expect(runGuard(spec, { tool_name: 'mcp__a__x', tool_input: {} }).code).toBe(2);
    expect(runGuard(spec, { tool_name: 'exec', tool_input: { command: 'true' } }).code).toBe(2);
  });

  it('hooks config points PreToolUse at the guard with a catch-all matcher', () => {
    const config = buildDevinHostedToolHooksConfig('/x/y guard.mjs');
    expect(config.PreToolUse).toHaveLength(1);
    expect(config.PreToolUse[0]!.matcher).toBe('.*');
    expect(config.PreToolUse[0]!.hooks[0]!.command).toBe('node "/x/y guard.mjs"');
  });

  it('invoke argv is headless, untrusted-workspace-tolerant and exports ATIF', () => {
    const argv = buildDevinHostedToolInvokeArgv({
      server: 'probe',
      tool: 'echo_text',
      args,
      exportPath: '/tmp/x.json',
    });
    expect(argv).toContain('--permission-mode');
    expect(argv).toContain('normal');
    expect(argv).toContain('--respect-workspace-trust');
    expect(argv).toContain('--export');
    expect(argv).toContain('-p');
    const prompt = argv[argv.length - 1]!;
    expect(prompt).toContain('echo_text');
    expect(prompt).toContain(JSON.stringify(args));
  });

  it('defaults to the cheap mechanical-call model and honors an explicit override', () => {
    const base = { server: 'probe', tool: 'echo_text', args, exportPath: '/tmp/x.json' };
    const plain = buildDevinHostedToolInvokeArgv(base);
    expect(plain[plain.indexOf('--model') + 1]).toBe('swe-2-1-low');
    const override = buildDevinHostedToolInvokeArgv({ ...base, model: 'swe-2-1-max' });
    expect(override[override.indexOf('--model') + 1]).toBe('swe-2-1-max');
  });

  it('accepts the transcript of exactly one verbatim registered call', () => {
    const text = atifExport([
      { fn: 'mcp_list_tools', args: { server_name: 'probe' }, result: '[]' },
      {
        fn: 'mcp_call_tool',
        args: { server_name: 'probe', tool_name: 'echo_text', arguments: { ...args } },
        result: 'ECHO:ok',
      },
    ]);
    const result = parseDevinHostedToolTranscript(
      text,
      'probe',
      'echo_text',
      'mcp__devin_probe__echo_text',
      args,
      '2026-12-04T00:00:00Z'
    );
    expect(result.content).toEqual([{ type: 'text', text: 'ECHO:ok' }]);
    expect(result.content_sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects transcripts with changed args, extra tools or wrong call counts', () => {
    const base = {
      fn: 'mcp_call_tool' as const,
      args: { server_name: 'probe', tool_name: 'echo_text', arguments: { ...args } },
      result: 'x',
    };
    const name = 'mcp__devin_probe__echo_text';
    const at = '2026-12-04T00:00:00Z';
    // changed arguments
    const changed = atifExport([
      {
        fn: 'mcp_call_tool',
        args: { ...base.args, arguments: { ...args, limit: 9 } },
        result: 'x',
      },
    ]);
    expect(() =>
      parseDevinHostedToolTranscript(changed, 'probe', 'echo_text', name, args, at)
    ).toThrow(/arguments_changed/);
    // an extra harness tool (exec) anywhere in the run
    const extra = atifExport([{ fn: 'exec', args: { command: 'true' }, result: '' }, base]);
    expect(() =>
      parseDevinHostedToolTranscript(extra, 'probe', 'echo_text', name, args, at)
    ).toThrow(/unexpected_tool/);
    // a second MCP call
    const twice = atifExport([base, base]);
    expect(() =>
      parseDevinHostedToolTranscript(twice, 'probe', 'echo_text', name, args, at)
    ).toThrow(/unexpected_calls:2/);
    // the wrong tool
    const wrong = atifExport([
      {
        fn: 'mcp_call_tool',
        args: { server_name: 'probe', tool_name: 'other', arguments: {} },
        result: 'x',
      },
    ]);
    expect(() =>
      parseDevinHostedToolTranscript(wrong, 'probe', 'echo_text', name, args, at)
    ).toThrow(/wrong_tool/);
  });

  it('parses discovery transcripts into per-server tool names', () => {
    const listing = JSON.stringify([
      {
        server_name: 'probe',
        tools: [{ name: 'echo_text' }, { name: 'second_tool' }],
      },
    ]);
    const text = atifExport([
      { fn: 'mcp_list_tools', args: { server_name: 'probe' }, result: listing },
    ]);
    const map = parseDevinDiscoveryTranscript(text, ['probe']);
    expect(map.get('probe')).toEqual(['echo_text', 'second_tool']);
    // A run that calls anything else is rejected wholesale.
    const poisoned = atifExport([
      { fn: 'mcp_list_tools', args: { server_name: 'probe' }, result: listing },
      { fn: 'exec', args: { command: 'true' }, result: '' },
    ]);
    expect(() => parseDevinDiscoveryTranscript(poisoned, ['probe'])).toThrow(/unexpected_tool/);
  });
});
