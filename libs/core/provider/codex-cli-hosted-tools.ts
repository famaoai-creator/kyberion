import { CodexAppServerAdapter } from '../agent/agent-codex-app-server-adapter.js';
import { canonicalJson } from '../foundation/canonical-json.js';
import { sha256Hex } from '../foundation/hash.js';
import { parseSafeJsonInput } from '../foundation/json.js';
import { isRecord } from '../foundation/text.js';
import type {
  HostedToolDescriptor,
  HostedToolInventory,
  HostedToolInvocation,
  HostedToolResult,
} from '../reasoning/reasoning-backend-contracts.js';
import {
  createScratchWorkspace,
  deleteRegisteredWorkspace,
} from '../workforce/workspace-ledger.js';
import type { CodexCliQueryOptions } from './codex-cli-query.js';
import { classifyHostedToolEffect } from './hosted-tool-effect.js';

export const CODEX_HOSTED_TOOL_PREFIX = 'mcp__codex_';
const SERVER_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const TOOL_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_PAGES = 20;

function validServer(name: string): boolean {
  // The separator must identify one exact registered server.
  return SERVER_ID.test(name) && !name.includes('__') && !name.endsWith('_');
}

function parseName(name: string): { server: string; tool: string } {
  const split = name.indexOf('__', CODEX_HOSTED_TOOL_PREFIX.length);
  const server = name.slice(CODEX_HOSTED_TOOL_PREFIX.length, split);
  const tool = name.slice(split + 2);
  if (
    !name.startsWith(CODEX_HOSTED_TOOL_PREFIX) ||
    split < 0 ||
    name.length > 200 ||
    !validServer(server) ||
    !TOOL_ID.test(tool)
  )
    throw new Error('hosted_tool_invalid_name');
  return { server, tool };
}

function deadlineFor(timeoutMs: number): number {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647)
    throw new Error('hosted_tool_invalid_timeout');
  return performance.now() + timeoutMs;
}

function remainingTime(deadline: number): number {
  const remaining = Math.ceil(deadline - performance.now());
  if (remaining <= 0) throw new Error('hosted_tool_timeout');
  return remaining;
}

function serverConnectionProblem(status: Record<string, unknown>): string | undefined {
  if (status.authStatus === 'notLoggedIn' || status.runtimeStatus === 'authenticationRequired')
    return 'authentication required';
  if (status.toolsError || status.runtimeStatus === 'failed') return 'tool discovery failed';
  if (status.runtimeStatus === 'disabled') return 'server disabled';
  if (status.environmentId !== undefined && status.environmentId !== null)
    return 'environment-scoped connection';
  return undefined;
}

async function withSession<T>(
  options: CodexCliQueryOptions,
  deadline: number,
  run: (adapter: CodexAppServerAdapter) => Promise<T>
): Promise<T> {
  const startupTimeout = Math.min(20_000, remainingTime(deadline));
  const workspace = createScratchWorkspace({});
  const adapter = new CodexAppServerAdapter({
    cwd: workspace.path,
    codexProfile: options.codexProfile,
    timeoutMs: startupTimeout,
    hostedMcp: { bin: options.bin },
  });
  try {
    await adapter.boot();
    return await run(adapter);
  } finally {
    try {
      await adapter.shutdown();
    } finally {
      deleteRegisteredWorkspace(workspace.id);
    }
  }
}

export async function listCodexHostedTools(
  options: CodexCliQueryOptions,
  query: { servers: string[] }
): Promise<HostedToolInventory> {
  const queried = [...new Set(query.servers)];
  if (!queried.length || queried.some((keyword) => !keyword.trim() || keyword.length > 64))
    throw new Error('hosted_tool_invalid_server_keyword');
  const keywords = queried.map((keyword) => keyword.trim().toLowerCase().replaceAll('-', '_'));
  const deadline = deadlineFor(options.timeoutMs ?? 60_000);
  return withSession(options, deadline, async (adapter) => {
    const tools = new Map<string, HostedToolDescriptor>();
    const seenCursors = new Set<string>();
    const unavailable = new Map<string, string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await adapter.listHostedMcpServers(cursor, remainingTime(deadline));
      if (!isRecord(result) || !Array.isArray(result.data))
        throw new Error('hosted_tool_invalid_inventory');
      for (const status of result.data) {
        if (!isRecord(status) || typeof status.name !== 'string') continue;
        const server = status.name;
        if (
          !validServer(server) ||
          !keywords.some((keyword) => server.toLowerCase().replaceAll('-', '_').includes(keyword))
        )
          continue;
        const connectionProblem = serverConnectionProblem(status);
        if (connectionProblem || !isRecord(status.tools)) {
          unavailable.set(server, connectionProblem ?? 'invalid tool inventory');
          continue;
        }
        for (const definition of Object.values(status.tools)) {
          if (
            !isRecord(definition) ||
            typeof definition.name !== 'string' ||
            !TOOL_ID.test(definition.name)
          )
            continue;
          const name = `${CODEX_HOSTED_TOOL_PREFIX}${server}__${definition.name}`;
          if (name.length > 200) continue;
          tools.set(name, { name, server: `codex_${server}` });
        }
      }
      if (result.nextCursor === undefined || result.nextCursor === null) {
        return {
          backend: 'codex-cli',
          identity: 'operator',
          observed_at: new Date().toISOString(),
          queried,
          tools: [...tools.values()].sort((a, b) => a.name.localeCompare(b.name)),
          ...(unavailable.size
            ? {
                unavailable: [...unavailable].map(([server, error]) => ({
                  backend: 'codex-cli',
                  server,
                  error,
                })),
              }
            : {}),
        };
      }
      if (
        typeof result.nextCursor !== 'string' ||
        !result.nextCursor ||
        seenCursors.has(result.nextCursor)
      )
        throw new Error('hosted_tool_invalid_inventory_cursor');
      cursor = result.nextCursor;
      seenCursors.add(cursor);
    }
    throw new Error('hosted_tool_inventory_page_limit');
  });
}

export async function invokeCodexHostedTool(
  options: CodexCliQueryOptions,
  request: HostedToolInvocation
): Promise<HostedToolResult> {
  const name = request.tool;
  const { server, tool } = parseName(name);
  if (!request.effectPatterns) throw new Error('hosted_tool_effect_patterns_required');
  if (classifyHostedToolEffect(tool, request.effectPatterns) !== 'read')
    throw new Error(`hosted_tool_not_read:${tool}`);
  const deadline = deadlineFor(request.timeoutMs ?? options.timeoutMs ?? 60_000);
  const args: unknown = parseSafeJsonInput(JSON.stringify(request.args), 'hosted tool arguments');
  if (!isRecord(args)) throw new Error('hosted_tool_invalid_arguments');
  return withSession(options, deadline, async (adapter) => {
    const result = await adapter.callHostedMcpTool(server, tool, args, remainingTime(deadline));
    if (!isRecord(result) || !Array.isArray(result.content))
      throw new Error('hosted_tool_result_missing');
    if (result.isError) throw new Error('hosted_tool_error');
    const content = result.content;
    return {
      tool: name,
      args,
      captured_at: new Date().toISOString(),
      content,
      content_sha256: sha256Hex(canonicalJson(content)),
    };
  });
}
