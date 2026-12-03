import { describe, expect, it } from 'vitest';
import {
  buildHostedToolDiscoveryArgv,
  buildHostedToolInvokeArgv,
  invokeClaudeCliHostedTool,
  parseHostedToolDiscoveryStream,
  parseHostedToolInvokeStream,
} from './claude-cli-hosted-tools.js';

const TOOL = 'mcp__claude_ai_Slack__slack_read_channel';
const args = { channel_id: 'C000', oldest: '1764115200', limit: 100 };

type Block = Record<string, unknown>;
const stream = (uses: Block[], results: Block[]) =>
  [
    JSON.stringify({ type: 'system', subtype: 'init' }),
    JSON.stringify({
      type: 'assistant',
      message: { content: uses.map((use) => ({ type: 'tool_use', ...use })) },
    }),
    JSON.stringify({
      type: 'user',
      message: { content: results.map((result) => ({ type: 'tool_result', ...result })) },
    }),
    JSON.stringify({ type: 'result', subtype: 'success', total_cost_usd: 0.01 }),
  ].join('\n');
const text = (id: string, value: string, isError = false) => ({
  tool_use_id: id,
  is_error: isError,
  content: [{ type: 'text', text: value }],
});

describe('claude CLI hosted tools', () => {
  it('builds hardened headless argv for invoke and discovery', () => {
    const argv = buildHostedToolInvokeArgv(TOOL, args, 'haiku');
    expect(argv[argv.indexOf('--allowedTools') + 1]).toBe(TOOL);
    // No user settings, deny anything not pre-approved, no --tools (it disables tool loading).
    expect(argv[argv.indexOf('--setting-sources') + 1]).toBe('project');
    expect(argv[argv.indexOf('--permission-mode') + 1]).toBe('dontAsk');
    expect(argv).not.toContain('--tools');
    expect(argv).toEqual(
      expect.arrayContaining(['--disallowedTools', 'Bash', 'Write', '--no-session-persistence'])
    );
    const discovery = buildHostedToolDiscoveryArgv(['Slack', 'Box'], 'haiku');
    expect(discovery[discovery.indexOf('--allowedTools') + 1]).toBe('ToolSearch');
    expect(discovery[1]).toContain('{"query":"+Box","max_results":200}');
  });

  it('keeps only the raw result of the registered call', () => {
    const result = parseHostedToolInvokeStream(
      stream(
        [
          { id: 'a', name: 'ToolSearch', input: { query: `select:${TOOL}` } },
          { id: 'b', name: TOOL, input: { ...args } },
        ],
        [text('a', 'loaded'), text('b', 'payload')]
      ),
      TOOL,
      args,
      '2026-12-03T00:00:00Z'
    );
    expect(result.content).toEqual([{ type: 'text', text: 'payload' }]);
    expect(result.cost_usd).toBe(0.01);
    expect(result.content_sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it('rejects changed arguments, extra or wrong tools and tool errors', () => {
    const run =
      (uses: Block[], isError = false) =>
      () =>
        parseHostedToolInvokeStream(
          stream(uses, [text(String(uses[uses.length - 1]!.id), 'x', isError)]),
          TOOL,
          args,
          'now'
        );
    expect(run([{ id: 'b', name: TOOL, input: { ...args, limit: 5 } }])).toThrow(
      /arguments_changed/
    );
    expect(
      run([
        { id: 'b', name: TOOL, input: args },
        { id: 'c', name: TOOL, input: args },
      ])
    ).toThrow(/unexpected_calls:2/);
    expect(
      run([{ id: 'b', name: 'mcp__claude_ai_Slack__slack_send_message', input: args }])
    ).toThrow(/wrong_tool/);
    expect(run([{ id: 'b', name: TOOL, input: args }], true)).toThrow(/hosted_tool_error/);
  });

  it('reads tool names from tool_reference blocks and refuses any non-search call', () => {
    const discovered = parseHostedToolDiscoveryStream(
      stream(
        [{ id: 'a', name: 'ToolSearch', input: { query: '+Slack' } }],
        [
          {
            tool_use_id: 'a',
            content: [
              { type: 'tool_reference', tool_name: TOOL },
              { type: 'tool_reference', tool_name: 'mcp__claude_ai_Box__who_am_i' },
              { type: 'tool_reference', tool_name: 'Bash' },
            ],
          },
        ]
      )
    );
    expect(discovered.tools).toEqual([
      { name: 'mcp__claude_ai_Box__who_am_i', server: 'claude_ai_Box' },
      { name: TOOL, server: 'claude_ai_Slack' },
    ]);
    expect(() =>
      parseHostedToolDiscoveryStream(stream([{ id: 'a', name: TOOL, input: {} }], []))
    ).toThrow(/discovery_called/);
  });

  it('rejects malformed tool names before starting a process', async () => {
    for (const bad of ['Bash', 'mcp__slack', 'mcp___x', 'mcp__slack__', 'mcp__a-b__c'])
      await expect(
        invokeClaudeCliHostedTool('/nonexistent/claude', { tool: bad, args: {} })
      ).rejects.toThrow(/invalid_name/);
    const started = Date.now();
    await expect(
      invokeClaudeCliHostedTool('/nonexistent/claude', {
        tool: `mcp__0${'__0'.repeat(50_000)}!`,
        args: {},
      })
    ).rejects.toThrow(/invalid_name/);
    expect(Date.now() - started).toBeLessThan(500);
  });
});
