import { describe, expect, it } from 'vitest';
import productClasses from '../../../knowledge/product/orchestration/information-classes.json';
import policyJson from '../../../knowledge/product/governance/hosted-tool-policy.json';
import {
  discoverHostedTools,
  extractHostedRecords,
  probeHostedToolAccess,
  resolveHostedToolArgs,
  type HostedToolBackend,
} from './hosted-tool-capture.js';
import type { HostedToolPolicy } from './hosted-tool-policy.js';
import { extractInformationClassWindow, renderClassExtraction } from './class-extract.js';
import { assertInventoryEntryText, buildInformationClassIndex } from './information-classes.js';
import type { InformationAssetInventoryEntry, InformationClassDefinition } from './types.js';
import type { HostedToolResult } from '../reasoning/reasoning-backend-contracts.js';

const policy = policyJson as HostedToolPolicy;
const TOOL = 'mcp__claude_ai_Slack__slack_read_channel';
const window = { start: '2026-11-26T00:00:00.000Z', end: '2026-12-03T00:00:00.000Z' };
const args = { channel_id: 'C000', oldest: '1764115200', limit: 100 };

const slackText = JSON.stringify({
  messages:
    'Channel: #incidents (C000)\n\nalice: [2026-11-30 16:45:40 JST]\n> <!channel>\n> :rotating_light: 障害\n> API 基盤で接続エラー\n\nbob: [2026-11-20 09:00:00 JST]\n> old message\n',
});

const result = (
  tool: string,
  text: string,
  extra: Partial<HostedToolResult> = {}
): HostedToolResult => ({
  tool,
  args: {},
  captured_at: 'now',
  content: [{ type: 'text', text }],
  content_sha256: 'f'.repeat(64),
  ...extra,
});

describe('hosted tool discovery and probe', () => {
  it('resolves window tokens in registered arguments', () => {
    expect(
      resolveHostedToolArgs(
        { oldest: '{{window_start_epoch}}', nested: ['{{window_end_iso}}'] },
        window
      )
    ).toEqual({ oldest: '1795651200', nested: ['2026-12-03T00:00:00.000Z'] });
  });

  it('classifies discovered tools against the policy', async () => {
    const backend: HostedToolBackend = {
      name: 'fake',
      listHostedTools: async (query) => ({
        backend: 'fake',
        identity: 'operator',
        observed_at: 'now',
        queried: query.servers,
        tools: [
          { name: TOOL, server: 'claude_ai_Slack' },
          { name: 'mcp__claude_ai_Slack__slack_send_message', server: 'claude_ai_Slack' },
        ],
      }),
    };
    const { inventory, tools } = await discoverHostedTools(backend, { policy });
    expect(inventory.queried).toEqual(policy.discovery_servers);
    expect(tools).toEqual([
      {
        name: TOOL,
        server: 'claude_ai_Slack',
        status: 'allowed_read',
        effect: 'read',
        format: 'message',
      },
      {
        name: 'mcp__claude_ai_Slack__slack_send_message',
        server: 'claude_ai_Slack',
        status: 'not_listed',
        effect: 'write',
      },
    ]);
    await expect(discoverHostedTools({ name: 'stub' }, { policy })).rejects.toThrow(
      /unsupported_backend:stub/
    );
  });

  it('probes with the policy overrides and records the outcome without throwing', async () => {
    const calls: unknown[] = [];
    const backend: HostedToolBackend = {
      name: 'fake',
      invokeHostedTool: async (request) => {
        calls.push(request.args);
        expect(request.effectPatterns).toEqual(policy.effect_patterns);
        return result(request.tool, slackText, { content_sha256: 'a'.repeat(64) });
      },
    };
    const access = {
      route: 'hosted_tool' as const,
      tool: TOOL,
      args: { channel_id: 'C000', oldest: '{{window_start_epoch}}', limit: 100 },
    };
    const now = () => new Date('2026-12-03T00:00:00Z');
    const probe = await probeHostedToolAccess(access, backend, { policy, now });
    expect(calls[0]).toEqual({ channel_id: 'C000', oldest: '1793664000', limit: 1 });
    expect(probe).toEqual({
      at: '2026-12-03T00:00:00.000Z',
      status: 'ok',
      item_count: 2,
      content_sha256: 'a'.repeat(64),
    });
    const denied = await probeHostedToolAccess(
      { ...access, tool: 'mcp__claude_ai_Slack__slack_send_message' },
      backend,
      { policy, now }
    );
    expect(denied).toMatchObject({ status: 'failed', error: expect.stringMatching(/not_allowed/) });
    expect(calls).toHaveLength(1);
  });
});

describe('hosted record normalization', () => {
  it('reads concise Slack history inside the window, skipping mentions for the title', () => {
    expect(extractHostedRecords(result(TOOL, slackText), window, policy)).toEqual([
      {
        format: 'message',
        id: '2026-11-30T07:45:40.000Z',
        at: '2026-11-30T07:45:40.000Z',
        title: '障害 / API 基盤で接続エラー',
        author: 'alice',
      },
    ]);
  });

  it('counts undated entries when no window is given (probe)', () => {
    const text = JSON.stringify({ entries: [{ id: '1', name: '2025', type: 'folder' }] });
    const box = result('mcp__claude_ai_Box__list_folder_content_by_folder_id', text);
    expect(extractHostedRecords(box, window, policy)).toEqual([]);
    expect(extractHostedRecords(box, undefined, policy)).toEqual([
      { format: 'file_entry', id: '1', title: '2025', kind: 'folder' },
    ]);
  });

  it('dates Box entries by their YYYYMMDD name prefix', () => {
    const text = JSON.stringify({
      entries: [
        { id: '1', name: '2025', type: 'folder' },
        { id: '2', name: '20261114_API基盤_接続障害', type: 'folder' },
        { id: '3', name: '20261201_アプリ_ログイン不可', type: 'folder' },
      ],
    });
    expect(
      extractHostedRecords(
        result('mcp__claude_ai_Box__list_folder_content_by_folder_id', text),
        window,
        policy
      )
    ).toEqual([
      {
        format: 'file_entry',
        id: '3',
        at: '2026-11-30T15:00:00.000Z',
        title: '20261201_アプリ_ログイン不可',
        kind: 'folder',
      },
    ]);
  });
});

describe('class-driven extraction', () => {
  const index = buildInformationClassIndex(productClasses as InformationClassDefinition[]);
  const base = {
    scope: { tenant_slug: 'acme', organization_id: 'acme' },
    container: { kind: 'chat_channel' as const, provider: 'slack', ref: 'C000' },
    tier: 'confidential' as const,
    authoritative: true,
    reviewed_at: '2026-12-01T00:00:00Z',
    review_interval_seconds: 90 * 86400,
    enabled: true,
    version: 1,
    updated_at: '2026-12-01T00:00:00Z',
  };
  const inventory: InformationAssetInventoryEntry[] = [
    {
      ...base,
      inventory_id: 'chat',
      title: 'Incident channel',
      information_classes: ['incident.record'],
      access: { route: 'hosted_tool', tool: TOOL, args },
    },
    {
      ...base,
      inventory_id: 'tracker',
      title: 'Incident tracker',
      information_classes: ['incident.record'],
    },
    {
      ...base,
      inventory_id: 'broken',
      title: 'Broken',
      information_classes: ['incident.record'],
      access: { route: 'hosted_tool', tool: TOOL, args: { channel_id: 'X' } },
    },
    { ...base, inventory_id: 'specs', title: 'Specs', information_classes: ['design.spec'] },
  ];

  it('reads routed places for the class, lists places without a route and keeps failures', async () => {
    const extraction = await extractInformationClassWindow(
      { inventory, index, classTerm: '障害', window },
      {
        capture: async (access) => {
          if (access.args.channel_id === 'X') throw new Error('hosted_tool_error');
          return {
            tool: access.tool,
            args: access.args,
            captured_at: 'now',
            content: [{ type: 'text', text: slackText }],
            content_sha256: 'a'.repeat(64),
            cost_usd: 0.01,
          };
        },
        extract: (capture, w) => extractHostedRecords(capture, w, policy),
        now: () => new Date('2026-12-03T00:00:00Z'),
      }
    );
    expect(extraction.sources.map((source) => [source.inventory_id, source.status])).toEqual([
      ['chat', 'captured'],
      ['tracker', 'no_route'],
      ['broken', 'failed'],
    ]);
    expect(extraction.totals).toMatchObject({
      items: 1,
      captured: 1,
      failed: 1,
      no_route: 1,
      cost_usd: 0.01,
    });
    expect(renderClassExtraction(extraction)).toContain('No access route is registered');
  });

  it('escapes captured text so it cannot change the extraction markdown', () => {
    const text = renderClassExtraction({
      class_id: 'incident.record',
      class_title: '障害',
      window,
      generated_at: 'now',
      sources: [
        {
          inventory_id: 'inv-1',
          title: 'Ops | <room>',
          classes: ['incident.record'],
          status: 'captured',
          items: [{ format: 'message', id: 'm|1', title: 'a\\| b\nc <x>' }],
        },
        {
          inventory_id: 'inv-2',
          title: 'Broken',
          classes: ['incident.record'],
          status: 'failed',
          items: [],
          error: 'bad\n## injected',
        },
      ],
      connected_locations: [],
      totals: { sources: 2, captured: 1, failed: 1, no_route: 0, items: 1, cost_usd: 0 },
    });
    expect(text).toContain('## Ops \\| &lt;room&gt; (inv-1)');
    expect(text).toContain('| — | m\\|1 | a\\\\\\| b c &lt;x&gt; |');
    expect(text).toContain('Error: bad ## injected');
    expect(text).not.toMatch(/^## injected/m);
  });

  it('accepts only allow-listed read-only tools and credential-free arguments on save', () => {
    const entry = inventory[0]!;
    expect(() => assertInventoryEntryText(entry)).not.toThrow();
    expect(() =>
      assertInventoryEntryText({
        ...entry,
        access: {
          route: 'hosted_tool',
          tool: 'mcp__claude_ai_Slack__slack_send_message',
          args,
        },
      })
    ).toThrow(/not an allowed read-only hosted tool/);
    expect(() =>
      assertInventoryEntryText({
        ...entry,
        access: {
          route: 'hosted_tool',
          tool: TOOL,
          args: { url: 'https://x.example/?token=abc' },
        },
      })
    ).toThrow(/credential/);
  });
});
