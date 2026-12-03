import { beforeEach, describe, expect, it, vi } from 'vitest';
import { maybeWrapWithDispatcher } from '../agent/agent-dispatch.js';
import { runInExecutionScope } from '../foundation/execution-scope.js';
import { canonicalJson } from '../foundation/canonical-json.js';
import { sha256Hex } from '../foundation/hash.js';
import { captureHostedTool } from '../information-assets/hosted-tool-capture.js';
import {
  classifyHostedTools,
  loadHostedToolPolicy,
} from '../information-assets/hosted-tool-policy.js';
import { FailoverReasoningBackend } from '../reasoning/reasoning-backend.js';
import { ShellClaudeCliBackend } from '../shell/shell-claude-cli-backend.js';
import { CodexCliReasoningBackend } from './codex-cli-reasoning-backend.js';

const rpc = vi.hoisted(() => ({
  boot: vi.fn(),
  shutdown: vi.fn(),
  listHostedMcpServers: vi.fn(),
  callHostedMcpTool: vi.fn(),
}));
vi.mock('../agent/agent-codex-app-server-adapter.js', () => ({
  CodexAppServerAdapter: class {
    boot = rpc.boot;
    shutdown = rpc.shutdown;
    listHostedMcpServers = rpc.listHostedMcpServers;
    callHostedMcpTool = rpc.callHostedMcpTool;
  },
}));
vi.mock('../workforce/workspace-ledger.js', () => ({
  createScratchWorkspace: () => ({ id: 'hosted-tool-test', path: '/fixture' }),
  deleteRegisteredWorkspace: vi.fn(),
}));

const read = 'mcp__codex_slack__read_fixture';
const effectPatterns = { read: ['^read_'], write: ['^write_'] };

describe('Codex reasoning backend hosted MCP tools', () => {
  beforeEach(() => vi.resetAllMocks());

  it('lists matching operator servers across pages without calling a tool', async () => {
    rpc.listHostedMcpServers
      .mockResolvedValueOnce({
        data: [{ name: 'google-drive', tools: { read_fixture: { name: 'read-data' } } }],
        nextCursor: 'next',
      })
      .mockResolvedValueOnce({
        data: [
          { name: 'slack', tools: { protocol_key: { name: 'read_fixture' } } },
          { name: 'slack_other', authStatus: 'notLoggedIn', tools: { read: { name: 'read' } } },
        ],
        nextCursor: null,
      });
    const backend = new CodexCliReasoningBackend();
    await expect(
      backend.listHostedTools({ servers: ['Slack', 'Google_Drive'] })
    ).resolves.toMatchObject({
      backend: 'codex-cli',
      identity: 'operator',
      tools: [
        { name: 'mcp__codex_google-drive__read-data', server: 'codex_google-drive' },
        { name: read, server: 'codex_slack' },
      ],
      unavailable: [
        { backend: 'codex-cli', server: 'slack_other', error: 'authentication required' },
      ],
    });
    expect(backend.handlesHostedTool(read)).toBe(true);
    expect(backend.handlesHostedTool('mcp__cursor_slack__read_fixture')).toBe(false);
    expect(rpc.listHostedMcpServers).toHaveBeenNthCalledWith(2, 'next', expect.any(Number));
    expect(rpc.callHostedMcpTool).not.toHaveBeenCalled();
    expect(rpc.shutdown).toHaveBeenCalledOnce();
  });

  it('sends exactly one qualified read with the original arguments and hashes raw content', async () => {
    const content = [{ type: 'text', text: '日本語' }];
    const args = { channel: 'fixture', options: { limit: 1 } };
    rpc.callHostedMcpTool.mockResolvedValue({ content });
    await expect(
      new CodexCliReasoningBackend().invokeHostedTool({ tool: read, args, effectPatterns })
    ).resolves.toMatchObject({
      tool: read,
      args,
      content,
      content_sha256: sha256Hex(canonicalJson(content)),
    });
    expect(rpc.callHostedMcpTool).toHaveBeenCalledExactlyOnceWith(
      'slack',
      'read_fixture',
      args,
      expect.any(Number)
    );
    expect(rpc.shutdown).toHaveBeenCalledOnce();
  });

  it('spends the startup time from the invocation budget', async () => {
    let now = 100;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    rpc.boot.mockImplementation(async () => {
      now += 30;
    });
    rpc.callHostedMcpTool.mockResolvedValue({ content: [] });
    try {
      await new CodexCliReasoningBackend().invokeHostedTool({
        tool: read,
        args: {},
        effectPatterns,
        timeoutMs: 50,
      });
      expect(rpc.callHostedMcpTool).toHaveBeenCalledExactlyOnceWith(
        'slack',
        'read_fixture',
        {},
        20
      );
      rpc.boot.mockImplementation(async () => {
        now += 50;
      });
      await expect(
        new CodexCliReasoningBackend().invokeHostedTool({
          tool: read,
          args: {},
          effectPatterns,
          timeoutMs: 50,
        })
      ).rejects.toThrow('hosted_tool_timeout');
      expect(rpc.callHostedMcpTool).toHaveBeenCalledTimes(1);
      expect(rpc.shutdown).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps the backend receiver when capturing a registered information asset', async () => {
    rpc.callHostedMcpTool.mockResolvedValue({ content: [] });
    const tool = 'mcp__codex_slack__slack_read_channel';
    await expect(
      captureHostedTool(
        { route: 'hosted_tool', tool, args: { limit: 1 } },
        { start: '2026-12-01T00:00:00Z', end: '2026-12-02T00:00:00Z' },
        new CodexCliReasoningBackend()
      )
    ).resolves.toMatchObject({ tool, content: [] });
    expect(rpc.callHostedMcpTool).toHaveBeenCalledExactlyOnceWith(
      'slack',
      'slack_read_channel',
      { limit: 1 },
      expect.any(Number)
    );
  });

  it('preserves Codex MCP operations through the configured dispatch wrapper', async () => {
    rpc.listHostedMcpServers.mockResolvedValue({ data: [] });
    const backend = maybeWrapWithDispatcher(new CodexCliReasoningBackend(), {
      KYBERION_HARNESS_SUBAGENT: '1',
    });
    expect(backend.handlesHostedTool?.(read)).toBe(true);
    expect(backend.invokeHostedTool).toBeDefined();
    await expect(backend.listHostedTools?.({ servers: ['slack'] })).resolves.toMatchObject({
      backend: 'codex-cli',
      tools: [],
    });
  });

  it('routes a Codex-qualified read to Codex when Claude comes first', async () => {
    const claude = new ShellClaudeCliBackend();
    const claudeCall = vi.spyOn(claude, 'invokeHostedTool');
    rpc.callHostedMcpTool.mockResolvedValue({ content: [] });
    const backend = new FailoverReasoningBackend([
      { backend: claude },
      { backend: new CodexCliReasoningBackend() },
    ]);
    await expect(
      backend.invokeHostedTool?.({
        tool: 'mcp__codex_google-drive__read-data',
        args: {},
        effectPatterns,
      })
    ).resolves.toMatchObject({ content: [] });
    expect(claudeCall).not.toHaveBeenCalled();
    expect(rpc.callHostedMcpTool).toHaveBeenCalledExactlyOnceWith(
      'google-drive',
      'read-data',
      {},
      expect.any(Number)
    );
  });

  it('classifies the entire tool name, including double underscores', async () => {
    const tool = 'mcp__codex_slack__write__read_fixture';
    const policy = loadHostedToolPolicy();
    expect(classifyHostedTools([{ name: tool, server: 'codex_slack' }], policy)[0]?.effect).toBe(
      'write'
    );
    await expect(
      new CodexCliReasoningBackend().invokeHostedTool({
        tool,
        args: {},
        effectPatterns: policy.effect_patterns,
      })
    ).rejects.toThrow('hosted_tool_not_read');
    expect(rpc.boot).not.toHaveBeenCalled();
  });

  it('rejects write tools before starting the app server', async () => {
    const backend = new CodexCliReasoningBackend();
    await expect(
      backend.invokeHostedTool({
        tool: 'mcp__codex_slack__write_fixture',
        args: {},
        effectPatterns,
      })
    ).rejects.toThrow('hosted_tool_not_read');
    expect(rpc.boot).not.toHaveBeenCalled();
  });

  it('does not expose the operator MCP session to tenant execution', async () => {
    await runInExecutionScope({ tenantSlug: 'example', tenantBound: true }, async () => {
      const backend = new CodexCliReasoningBackend();
      await expect(backend.listHostedTools({ servers: ['slack'] })).resolves.toMatchObject({
        identity: 'tenant_bound',
        tools: [],
      });
      await expect(
        backend.invokeHostedTool({ tool: read, args: {}, effectPatterns })
      ).rejects.toThrow('hosted_tool_unavailable_tenant_bound');
    });
    expect(rpc.boot).not.toHaveBeenCalled();
  });

  it('does not accept a failed MCP result as a capture', async () => {
    rpc.callHostedMcpTool.mockResolvedValue({ content: [], isError: true });
    await expect(
      new CodexCliReasoningBackend().invokeHostedTool({ tool: read, args: {}, effectPatterns })
    ).rejects.toThrow('hosted_tool_error');
    expect(rpc.shutdown).toHaveBeenCalledOnce();
  });
});
