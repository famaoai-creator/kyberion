/**
 * Hosted tools of cursor-agent: the MCP servers in the operator's Cursor
 * configuration (`~/.cursor/mcp.json`), discovered and called headless.
 *
 * - Discovery uses `cursor-agent mcp list` / `mcp list-tools <server>`: no model, no cost.
 * - Invocation runs `cursor-agent -p` in a dedicated workspace whose
 *   `.cursor/cli.json` is written before each call. cursor-agent cannot grant
 *   exactly one tool (a wildcard deny beats an allow, verified 2026-12-03), and
 *   without rules it runs write tools unasked. So the guard denies every tool of
 *   the target server that is a write or cannot be classified, every tool of the
 *   other servers, shell and file writes; reads it cannot exclude are tolerated.
 *   The result is still accepted only from the one registered call.
 *
 * Cursor keeps MCP logins per workspace path, so the operator logs in once in
 * the dedicated workspace (`cursor-agent mcp login <server>` there).
 */
import * as path from 'node:path';
import { safeMkdir } from '../secure-io.js';
import { writeJson } from '../foundation/json.js';
import { rootDir } from '../path-resolver.js';
import { sha256Hex } from '../foundation/hash.js';
import { canonicalJson } from '../foundation/canonical-json.js';
import { runHostedToolProcess } from './hosted-tool-process.js';
import { classifyHostedToolEffect, type HostedToolEffectPatterns } from './hosted-tool-effect.js';
import type {
  HostedToolDescriptor,
  HostedToolInventory,
  HostedToolInvocation,
  HostedToolResult,
} from '../reasoning/reasoning-backend-contracts.js';

export const CURSOR_HOSTED_TOOL_PREFIX = 'mcp__cursor_';
const SERVER_ID = /^[A-Za-z0-9_]{1,64}$/;
const TOOL_ID = /^[A-Za-z0-9_]{1,128}$/;
const LIST_LINE = /^([A-Za-z0-9_-]+):\s*(\S+)\s*$/;
const TOOL_LINE = /^-\s+([A-Za-z0-9_]+)\s*(?:\(|$)/;

/** Durable workspace path: the MCP logins are bound to it. */
export function cursorHostedToolWorkspace(): string {
  return path.join(rootDir(), 'active', 'shared', 'runtime', 'system', 'cursor-hosted-tools');
}

export function cursorHostedToolName(server: string, tool: string): string {
  return `${CURSOR_HOSTED_TOOL_PREFIX}${server}__${tool}`;
}

export function parseCursorHostedToolName(name: string): { server: string; tool: string } {
  // Split at the first `__` after the server's first character (no backtracking pattern).
  if (!name.startsWith(CURSOR_HOSTED_TOOL_PREFIX)) throw new Error('hosted_tool_invalid_name');
  const rest = name.slice(CURSOR_HOSTED_TOOL_PREFIX.length);
  const split = rest.indexOf('__', 1);
  const server = split > 0 ? rest.slice(0, split) : '';
  const tool = split > 0 ? rest.slice(split + 2) : '';
  if (!SERVER_ID.test(server) || !TOOL_ID.test(tool)) throw new Error('hosted_tool_invalid_name');
  return { server, tool };
}

/** `mcp list` lines: `<server>: <status>`. */
export function parseCursorMcpList(stdout: string): Array<{ server: string; status: string }> {
  const entries: Array<{ server: string; status: string }> = [];
  for (const line of stdout.split('\n')) {
    const match = line.trim().match(LIST_LINE);
    if (match) entries.push({ server: match[1]!, status: match[2]! });
  }
  return entries;
}

/** `mcp list-tools` lines: `- <tool> (<arg>, ...)`. */
export function parseCursorToolList(stdout: string): string[] {
  const tools: string[] = [];
  for (const line of stdout.split('\n')) {
    const match = line.trim().match(TOOL_LINE);
    if (match) tools.push(match[1]!);
  }
  return tools;
}

/** Permission rules for one call: deny writes / unknowns on the target server, everything elsewhere. */
export function buildCursorHostedToolPermissions(input: {
  server: string;
  tool: string;
  serverTools: readonly string[];
  otherServers: readonly string[];
  patterns: HostedToolEffectPatterns;
}): { permissions: { allow: string[]; deny: string[] } } {
  if (classifyHostedToolEffect(input.tool, input.patterns) !== 'read')
    throw new Error(`hosted_tool_not_read:${input.tool}`);
  const deny = input.serverTools
    .filter((name) => name !== input.tool)
    .filter((name) => classifyHostedToolEffect(name, input.patterns) !== 'read')
    .map((name) => `Mcp(${input.server}:${name})`);
  return {
    permissions: {
      allow: [],
      deny: [
        ...deny,
        ...input.otherServers.map((server) => `Mcp(${server}:*)`),
        'Shell(*)',
        'Write(**)',
      ],
    },
  };
}

export function buildCursorHostedToolInvokeArgv(
  server: string,
  tool: string,
  args: Record<string, unknown>,
  workspace: string,
  model?: string
): string[] {
  const prompt = [
    `Call the MCP tool ${tool} on server ${server} exactly once with exactly these arguments, copied verbatim, and nothing else:`,
    JSON.stringify(args),
    'Do not call any other tool. Do not summarize the result. Reply DONE.',
  ].join('\n');
  return [
    '-p',
    '--trust',
    '--output-format',
    'stream-json',
    '--workspace',
    workspace,
    ...(model ? ['--model', model] : []),
    prompt,
  ];
}

interface CursorMcpCall {
  args?: { name?: string; args?: unknown };
  result?: {
    success?: { content?: Array<{ text?: { text?: string } }>; isError?: boolean };
    permissionDenied?: { error?: string };
  };
}
interface CursorRecord {
  type?: string;
  subtype?: string;
  tool_call?: { mcpToolCall?: CursorMcpCall };
}

/** Keep only the verified raw result of the one registered MCP call. */
export function parseCursorHostedToolStream(
  stdout: string,
  server: string,
  tool: string,
  name: string,
  args: Record<string, unknown>,
  capturedAt: string
): HostedToolResult {
  const calls: CursorMcpCall[] = [];
  for (const line of stdout.split('\n')) {
    let record: CursorRecord;
    try {
      record = JSON.parse(line) as CursorRecord;
    } catch {
      continue;
    }
    if (
      record.type === 'tool_call' &&
      record.subtype === 'completed' &&
      record.tool_call?.mcpToolCall
    )
      calls.push(record.tool_call.mcpToolCall);
  }
  if (calls.length !== 1) throw new Error(`hosted_tool_unexpected_calls:${calls.length}`);
  const call = calls[0]!;
  if (call.args?.name !== `${server}-${tool}`)
    throw new Error(`hosted_tool_wrong_tool:${String(call.args?.name)}`);
  if (canonicalJson(call.args?.args ?? {}) !== canonicalJson(args))
    throw new Error('hosted_tool_arguments_changed');
  if (call.result?.permissionDenied) throw new Error('hosted_tool_permission_denied');
  const success = call.result?.success;
  if (!success || success.isError) throw new Error('hosted_tool_error');
  const content = (success.content ?? []).map((block) => ({
    type: 'text',
    text: String(block.text?.text ?? ''),
  }));
  return {
    tool: name,
    args,
    captured_at: capturedAt,
    content,
    content_sha256: sha256Hex(canonicalJson(content)),
  };
}

const DISCOVERY_TIMEOUT_MS = 60_000;

async function listServers(bin: string, cwd: string) {
  const stdout = await runHostedToolProcess(bin, ['mcp', 'list'], DISCOVERY_TIMEOUT_MS, { cwd });
  return parseCursorMcpList(stdout).filter((entry) => SERVER_ID.test(entry.server));
}

async function listTools(bin: string, cwd: string, server: string): Promise<string[]> {
  const stdout = await runHostedToolProcess(
    bin,
    ['mcp', 'list-tools', server],
    DISCOVERY_TIMEOUT_MS,
    { cwd }
  );
  return parseCursorToolList(stdout).filter((tool) => TOOL_ID.test(tool));
}

function ensureWorkspace(): string {
  const workspace = cursorHostedToolWorkspace();
  safeMkdir(path.join(workspace, '.cursor'), { recursive: true });
  return workspace;
}

export async function listCursorHostedTools(
  bin: string,
  query: { servers: string[] },
  options: { now?: () => Date } = {}
): Promise<HostedToolInventory> {
  const workspace = ensureWorkspace();
  const wanted = new Set(query.servers.map((server) => server.toLowerCase()));
  const tools: HostedToolDescriptor[] = [];
  for (const entry of await listServers(bin, workspace)) {
    // A server that still needs a login in this workspace lists no tools.
    if (!wanted.has(entry.server.toLowerCase()) || entry.status !== 'ready') continue;
    for (const tool of await listTools(bin, workspace, entry.server))
      tools.push({
        name: cursorHostedToolName(entry.server, tool),
        server: `cursor_${entry.server}`,
      });
  }
  return {
    backend: 'cursor-cli',
    identity: 'operator',
    observed_at: (options.now?.() ?? new Date()).toISOString(),
    queried: [...query.servers],
    tools: tools.sort((a, b) => a.name.localeCompare(b.name)),
  };
}

export async function invokeCursorHostedTool(
  bin: string,
  request: HostedToolInvocation,
  options: { now?: () => Date } = {}
): Promise<HostedToolResult> {
  const { server, tool } = parseCursorHostedToolName(request.tool);
  if (!request.effectPatterns) throw new Error('hosted_tool_effect_patterns_required');
  const workspace = ensureWorkspace();
  const servers = await listServers(bin, workspace);
  if (!servers.some((entry) => entry.server === server && entry.status === 'ready'))
    throw new Error(`hosted_tool_server_not_ready:${server}`);
  // Listed right before the call, so tools added to the server later are classified too.
  const serverTools = await listTools(bin, workspace, server);
  if (!serverTools.includes(tool)) throw new Error(`hosted_tool_not_found:${tool}`);
  const rules = buildCursorHostedToolPermissions({
    server,
    tool,
    serverTools,
    otherServers: servers.map((entry) => entry.server).filter((id) => id !== server),
    patterns: request.effectPatterns,
  });
  writeJson(path.join(workspace, '.cursor', 'cli.json'), rules);
  const stdout = await runHostedToolProcess(
    bin,
    buildCursorHostedToolInvokeArgv(server, tool, request.args, workspace, request.model),
    request.timeoutMs ?? 180_000,
    { cwd: workspace }
  );
  return parseCursorHostedToolStream(
    stdout,
    server,
    tool,
    request.tool,
    request.args,
    (options.now?.() ?? new Date()).toISOString()
  );
}
