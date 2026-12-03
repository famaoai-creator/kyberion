import { describe, expect, it } from 'vitest';
import policy from '../../../knowledge/product/governance/hosted-tool-policy.json';
import {
  buildCursorHostedToolInvokeArgv,
  buildCursorHostedToolPermissions,
  parseCursorHostedToolName,
  parseCursorHostedToolStream,
  parseCursorMcpList,
  parseCursorToolList,
} from './cursor-cli-hosted-tools.js';
import { classifyHostedToolEffect } from './hosted-tool-effect.js';

const patterns = policy.effect_patterns;
const args = { channel_id: 'C000', limit: 1, response_format: 'concise' };

const completed = (name: string, input: unknown, result: unknown) =>
  JSON.stringify({
    type: 'tool_call',
    subtype: 'completed',
    tool_call: { mcpToolCall: { args: { name, args: input }, result } },
  });
const success = (text: string) => ({
  success: { content: [{ text: { text } }], isError: false },
});

describe('cursor-agent hosted tools', () => {
  it('parses mcp list, list-tools and namespaced tool names', () => {
    expect(parseCursorMcpList('slack: ready\ngithub: requires_authentication\n')).toEqual([
      { server: 'slack', status: 'ready' },
      { server: 'github', status: 'requires_authentication' },
    ]);
    expect(
      parseCursorToolList(
        'Tools for slack (2):\n- slack_read_channel (channel_id, limit)\n- slack_send_message (channel_id, message)\n'
      )
    ).toEqual(['slack_read_channel', 'slack_send_message']);
    expect(parseCursorHostedToolName('mcp__cursor_slack__slack_read_channel')).toEqual({
      server: 'slack',
      tool: 'slack_read_channel',
    });
    expect(() => parseCursorHostedToolName('mcp__claude_ai_Slack__slack_read_channel')).toThrow(
      /invalid_name/
    );
    expect(parseCursorHostedToolName('mcp__cursor_box__search__files')).toEqual({
      server: 'box',
      tool: 'search__files',
    });
    for (const bad of [
      'mcp__cursor_',
      'mcp__cursor___x',
      'mcp__cursor_slack__',
      'mcp__cursor_a-b__c',
    ])
      expect(() => parseCursorHostedToolName(bad)).toThrow(/invalid_name/);
    // Linear: a long adversarial name is rejected at once (CodeQL js/polynomial-redos).
    const started = Date.now();
    expect(() => parseCursorHostedToolName(`mcp__cursor_0${'__0'.repeat(50_000)}!`)).toThrow(
      /invalid_name/
    );
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('denies writes and unclassified tools, other servers, shell and file writes — not reads', () => {
    const rules = buildCursorHostedToolPermissions({
      server: 'slack',
      tool: 'slack_read_channel',
      serverTools: [
        'slack_read_channel',
        'slack_read_thread',
        'slack_send_message',
        'slack_add_reaction',
        'slack_frobnicate',
      ],
      otherServers: ['github'],
      patterns,
    });
    expect(rules.permissions.allow).toEqual([]);
    expect(rules.permissions.deny).toEqual([
      'Mcp(slack:slack_send_message)',
      'Mcp(slack:slack_add_reaction)',
      'Mcp(slack:slack_frobnicate)',
      'Mcp(github:*)',
      'Shell(*)',
      'Write(**)',
    ]);
    expect(() =>
      buildCursorHostedToolPermissions({
        server: 'slack',
        tool: 'slack_send_message',
        serverTools: ['slack_send_message'],
        otherServers: [],
        patterns,
      })
    ).toThrow(/not_read/);
  });

  it('runs headless in the dedicated workspace without --force', () => {
    const argv = buildCursorHostedToolInvokeArgv('slack', 'slack_read_channel', args, '/ws');
    expect(argv[argv.indexOf('--workspace') + 1]).toBe('/ws');
    expect(argv).toEqual(expect.arrayContaining(['-p', '--output-format', 'stream-json']));
    expect(argv).not.toContain('--force');
    expect(argv).not.toContain('--yolo');
    expect(argv).not.toContain('--model');
  });

  it('keeps only the verified raw result of the one registered call', () => {
    const name = 'mcp__cursor_slack__slack_read_channel';
    const parse = (lines: string[]) =>
      parseCursorHostedToolStream(
        lines.join('\n'),
        'slack',
        'slack_read_channel',
        name,
        args,
        'now'
      );
    const result = parse([
      JSON.stringify({ type: 'system', subtype: 'init' }),
      JSON.stringify({ type: 'tool_call', subtype: 'completed', tool_call: { readToolCall: {} } }),
      completed('slack-slack_read_channel', args, success('{"messages":"x"}')),
    ]);
    expect(result).toMatchObject({
      tool: name,
      content: [{ type: 'text', text: '{"messages":"x"}' }],
    });
    expect(() =>
      parse([completed('slack-slack_read_channel', { ...args, limit: 9 }, success('x'))])
    ).toThrow(/arguments_changed/);
    expect(() => parse([completed('slack-slack_send_message', args, success('x'))])).toThrow(
      /wrong_tool/
    );
    expect(() =>
      parse([
        completed('slack-slack_read_channel', args, {
          permissionDenied: { error: 'Blocked by permissions configuration' },
        }),
      ])
    ).toThrow(/permission_denied/);
    expect(() =>
      parse([
        completed('slack-slack_read_thread', args, success('x')),
        completed('slack-slack_read_channel', args, success('x')),
      ])
    ).toThrow(/unexpected_calls:2/);
  });

  it('classifies every policy read tool as a read', () => {
    for (const entry of policy.tools)
      expect(classifyHostedToolEffect(entry.tool.split('__').pop()!, patterns)).toBe('read');
  });
});
