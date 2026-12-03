import { describe, expect, it } from 'vitest';
import {
  FailoverReasoningBackend,
  RoleAwareReasoningBackend,
  stubReasoningBackend,
} from './reasoning-backend.js';
import type { ReasoningBackend } from './reasoning-backend-contracts.js';

const hosted: ReasoningBackend = {
  ...stubReasoningBackend,
  name: 'hosted',
  listHostedTools: async (query) => ({
    backend: 'hosted',
    identity: 'operator',
    observed_at: 'now',
    queried: query.servers,
    tools: [{ name: 'mcp__s__read', server: 's' }],
  }),
  invokeHostedTool: async (request) => ({
    tool: request.tool,
    args: request.args,
    captured_at: 'now',
    content: [],
    content_sha256: '0'.repeat(64),
  }),
};

describe('hosted tools through reasoning wrappers', () => {
  it('failover merges discovery and routes each call to the backend that handles the tool', async () => {
    const cursorLike: ReasoningBackend = {
      ...hosted,
      name: 'cursor',
      listHostedTools: async (query) => ({
        backend: 'cursor',
        identity: 'operator',
        observed_at: 'later',
        queried: query.servers,
        tools: [{ name: 'mcp__cursor_s__read', server: 'cursor_s' }],
        unavailable: [{ backend: 'cursor', server: 'other', error: 'authentication required' }],
      }),
      invokeHostedTool: async (request) => ({
        tool: `cursor:${request.tool}`,
        args: request.args,
        captured_at: 'now',
        content: [],
        content_sha256: '0'.repeat(64),
      }),
      handlesHostedTool: (tool) => tool.startsWith('mcp__cursor_'),
    };
    const claudeLike: ReasoningBackend = {
      ...hosted,
      handlesHostedTool: (tool) => !tool.startsWith('mcp__cursor_'),
    };
    const broken: ReasoningBackend = {
      ...stubReasoningBackend,
      name: 'broken',
      listHostedTools: async () => {
        throw new Error('not logged in');
      },
    };
    const chain = new FailoverReasoningBackend([
      { backend: { ...stubReasoningBackend, name: 'plain' } },
      { backend: claudeLike },
      { backend: broken },
      { backend: cursorLike },
    ]);
    const inventory = await chain.listHostedTools!({ servers: ['s'] });
    expect(inventory.tools.map((tool) => tool.name)).toEqual([
      'mcp__s__read',
      'mcp__cursor_s__read',
    ]);
    expect(inventory.backend).toBe('hosted+cursor');
    expect(inventory.unavailable).toEqual([
      { backend: 'broken', error: 'not logged in' },
      { backend: 'cursor', server: 'other', error: 'authentication required' },
    ]);
    await expect(
      chain.invokeHostedTool!({ tool: 'mcp__cursor_s__read', args: {} })
    ).resolves.toMatchObject({ tool: 'cursor:mcp__cursor_s__read' });
    await expect(
      chain.invokeHostedTool!({ tool: 'mcp__s__read', args: {} })
    ).resolves.toMatchObject({
      tool: 'mcp__s__read',
    });
    expect(new FailoverReasoningBackend([{ backend: stubReasoningBackend }]).listHostedTools).toBe(
      undefined
    );
  });

  it('role-aware routing exposes the default backend hosted tools', async () => {
    const routed = new RoleAwareReasoningBackend(hosted);
    await expect(routed.listHostedTools!({ servers: ['s'] })).resolves.toMatchObject({
      tools: [{ name: 'mcp__s__read', server: 's' }],
    });
    expect(new RoleAwareReasoningBackend(stubReasoningBackend).invokeHostedTool).toBe(undefined);
  });
});
