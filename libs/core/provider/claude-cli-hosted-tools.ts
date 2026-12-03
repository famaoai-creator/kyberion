/**
 * Hosted tools of the claude CLI: the MCP connectors of the operator's claude.ai
 * login (Box, Slack, Gmail, ...), discovered and called through a headless run.
 *
 * - Discovery calls only ToolSearch (`+<Server>` keyword queries) and reads the
 *   raw tool_reference blocks; no connector tool is called.
 * - Invocation allows exactly one tool, keeps the raw tool_result from the
 *   stream-json transcript (never a model summary) and rejects the run when the
 *   model used other arguments, called another tool, or the tool failed.
 *
 * `--allowedTools` only adds to permissions the loaded settings grant, so runs
 * load no user settings (`--setting-sources project` in an empty registered
 * scratch workspace: no user allow-rules, default mode, hooks or plugins), deny
 * every tool that is not pre-approved (`--permission-mode dontAsk`) and also
 * disallow write-, exec-, egress- and scheduling-capable built-ins. `--tools`
 * is not used: restricting built-ins also removes the on-demand tool loading
 * connector tools need (verified live 2026-12-03).
 *
 * claude.ai connectors act with the operator's login. A tenant-bound launch is
 * isolated from operator MCP servers (claude-cli-tenant-isolation.ts), so the
 * backend refuses hosted tools under a task credential binding.
 */
import { runHostedToolProcess } from './hosted-tool-process.js';
import { sha256Hex } from '../foundation/hash.js';
import { canonicalJson } from '../foundation/canonical-json.js';
import type {
  HostedToolDescriptor,
  HostedToolInventory,
  HostedToolInvocation,
  HostedToolResult,
} from '../reasoning/reasoning-backend-contracts.js';

/** Built-ins that write, execute, schedule, message or reach the network. Defense in depth over dontAsk. */
const DISALLOWED_BUILTINS = [
  'Bash',
  'Edit',
  'Write',
  'NotebookEdit',
  'Read',
  'WebFetch',
  'WebSearch',
  'Task',
  'Agent',
  'Skill',
  'Workflow',
  'SendMessage',
  'PushNotification',
  'RemoteTrigger',
  'CronCreate',
  'CronDelete',
  'ScheduleWakeup',
  'Monitor',
  'EnterWorktree',
  'PublishPlugin',
  'ShareOnboardingGuide',
  'DesignSync',
];
const WORD = /^[A-Za-z0-9_]+$/;
/** `mcp__<server>__<tool>`, checked without a backtracking pattern. */
function isHostedToolName(name: string): boolean {
  if (!name.startsWith('mcp__')) return false;
  const rest = name.slice(5);
  if (!WORD.test(rest)) return false;
  const split = rest.indexOf('__', 1);
  return split > 0 && split + 2 < rest.length;
}
const SERVER_KEYWORD = /^[A-Za-z0-9_]{1,64}$/;

function hardening(allowed: string[], model: string, maxTurns: number): string[] {
  return [
    '--model',
    model,
    '--max-turns',
    String(maxTurns),
    '--setting-sources',
    'project',
    '--permission-mode',
    'dontAsk',
    '--allowedTools',
    ...allowed,
    '--disallowedTools',
    ...DISALLOWED_BUILTINS,
    '--output-format',
    'stream-json',
    '--verbose',
    '--no-session-persistence',
  ];
}

export function buildHostedToolInvokeArgv(
  tool: string,
  args: Record<string, unknown>,
  model: string
): string[] {
  const prompt = [
    `Load the tool ${tool} with ToolSearch (query "select:${tool}").`,
    'Then call it exactly once with exactly these arguments, copied verbatim, and nothing else:',
    JSON.stringify(args),
    'Do not call any other tool. Do not summarize the result. Reply DONE.',
  ].join('\n');
  return ['-p', prompt, ...hardening([tool], model, 4)];
}

export function buildHostedToolDiscoveryArgv(servers: readonly string[], model: string): string[] {
  const queries = servers.map((server) =>
    JSON.stringify({ query: `+${server}`, max_results: 200 })
  );
  const prompt = [
    'Call ToolSearch once for each of these argument objects, copied verbatim, and nothing else:',
    ...queries,
    'Do not call any other tool. Reply DONE.',
  ].join('\n');
  return ['-p', prompt, ...hardening(['ToolSearch'], model, servers.length + 2)];
}

interface StreamBlock {
  type?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  tool_name?: string;
  is_error?: boolean;
  content?: unknown;
}
interface StreamRecord {
  type?: string;
  message?: { content?: StreamBlock[] };
  total_cost_usd?: unknown;
}

function records(stdout: string): StreamRecord[] {
  return stdout
    .split('\n')
    .map((line) => {
      try {
        return JSON.parse(line) as StreamRecord;
      } catch {
        return undefined;
      }
    })
    .filter((record): record is StreamRecord => Boolean(record));
}

function costOf(list: StreamRecord[]): { cost_usd?: number } {
  const result = list.find((record) => record.type === 'result');
  return typeof result?.total_cost_usd === 'number' ? { cost_usd: result.total_cost_usd } : {};
}

function toolUses(list: StreamRecord[]): Array<[string, { name: string; input: unknown }]> {
  const uses = new Map<string, { name: string; input: unknown }>();
  for (const record of list)
    if (record.type === 'assistant')
      for (const block of record.message?.content ?? [])
        if (block.type === 'tool_use' && block.id)
          uses.set(block.id, { name: String(block.name), input: block.input });
  return [...uses.entries()];
}

function toolResults(list: StreamRecord[], id: string): StreamBlock[] {
  const found: StreamBlock[] = [];
  for (const record of list)
    if (record.type === 'user')
      for (const block of record.message?.content ?? [])
        if (block.type === 'tool_result' && block.tool_use_id === id) found.push(block);
  return found;
}

/** Keep only the verified raw result of the one registered call. */
export function parseHostedToolInvokeStream(
  stdout: string,
  tool: string,
  args: Record<string, unknown>,
  capturedAt: string
): HostedToolResult {
  const list = records(stdout);
  const calls = toolUses(list).filter(([, use]) => use.name !== 'ToolSearch');
  if (calls.length !== 1) throw new Error(`hosted_tool_unexpected_calls:${calls.length}`);
  const [callId, call] = calls[0]!;
  if (call.name !== tool) throw new Error(`hosted_tool_wrong_tool:${call.name}`);
  if (canonicalJson(call.input) !== canonicalJson(args))
    throw new Error('hosted_tool_arguments_changed');
  const block = toolResults(list, callId)[0];
  if (!block) throw new Error('hosted_tool_result_missing');
  if (block.is_error) throw new Error('hosted_tool_error');
  const content = Array.isArray(block.content)
    ? block.content
    : [{ type: 'text', text: String(block.content) }];
  return {
    tool,
    args,
    captured_at: capturedAt,
    content,
    content_sha256: sha256Hex(canonicalJson(content)),
    ...costOf(list),
  };
}

/** Tool names from the raw tool_reference blocks of ToolSearch results. */
export function parseHostedToolDiscoveryStream(stdout: string): {
  tools: HostedToolDescriptor[];
  cost_usd?: number;
} {
  const list = records(stdout);
  const names = new Set<string>();
  for (const [id, use] of toolUses(list)) {
    if (use.name !== 'ToolSearch') throw new Error(`hosted_tool_discovery_called:${use.name}`);
    for (const block of toolResults(list, id)) {
      const content = Array.isArray(block.content) ? (block.content as StreamBlock[]) : [];
      for (const item of content)
        if (item.type === 'tool_reference' && item.tool_name && isHostedToolName(item.tool_name))
          names.add(item.tool_name);
    }
  }
  const tools = [...names].sort().map((name) => ({ name, server: name.split('__')[1]! }));
  return { tools, ...costOf(list) };
}

export async function listClaudeCliHostedTools(
  bin: string,
  query: { servers: string[] },
  options: { model?: string; timeoutMs?: number; now?: () => Date } = {}
): Promise<HostedToolInventory> {
  const servers = [...new Set(query.servers)];
  if (!servers.length || servers.some((server) => !SERVER_KEYWORD.test(server)))
    throw new Error('hosted_tool_invalid_server_keyword');
  const stdout = await runHostedToolProcess(
    bin,
    buildHostedToolDiscoveryArgv(servers, options.model ?? 'haiku'),
    options.timeoutMs ?? 180_000
  );
  const parsed = parseHostedToolDiscoveryStream(stdout);
  return {
    backend: 'shell-claude-cli',
    identity: 'operator',
    observed_at: (options.now?.() ?? new Date()).toISOString(),
    queried: servers,
    ...parsed,
  };
}

export async function invokeClaudeCliHostedTool(
  bin: string,
  request: HostedToolInvocation,
  options: { now?: () => Date } = {}
): Promise<HostedToolResult> {
  if (!isHostedToolName(request.tool)) throw new Error('hosted_tool_invalid_name');
  const stdout = await runHostedToolProcess(
    bin,
    buildHostedToolInvokeArgv(request.tool, request.args, request.model ?? 'haiku'),
    request.timeoutMs ?? 180_000
  );
  return parseHostedToolInvokeStream(
    stdout,
    request.tool,
    request.args,
    (options.now?.() ?? new Date()).toISOString()
  );
}
