/**
 * Hosted-tool capture: find, check and read inventoried places through hosted
 * tools of the reasoning backend (MCP connectors reached through the backend's
 * own login, such as claude.ai Box or Slack), and normalize what comes back
 * into the record formats of the hosted tool policy.
 *
 * - discover: which hosted tools the backend can reach, classified against the policy.
 * - probe: one minimal read of a registered route, recorded as `access.last_probe`.
 * - capture: the raw result of the registered call for a window, then records.
 *
 * The backend verifies that the exact registered call ran and returns its raw
 * result (never a model summary). Normalization here is deterministic.
 */
import {
  assertAllowedHostedTool,
  classifyHostedTools,
  loadHostedToolPolicy,
  type ClassifiedHostedTool,
  type HostedRecordFormat,
  type HostedToolPolicy,
} from './hosted-tool-policy.js';
import type {
  InformationAccessProbe,
  InformationAccessRoute,
  InformationJson,
  InformationObject,
} from './types.js';
import type {
  HostedToolInventory,
  HostedToolInvocation,
  HostedToolResult,
} from '../reasoning/reasoning-backend-contracts.js';

export interface CaptureWindow {
  start: string;
  end: string;
}

/** The part of a reasoning backend hosted-tool capture needs. */
export interface HostedToolBackend {
  name: string;
  listHostedTools?: (query: { servers: string[] }) => Promise<HostedToolInventory>;
  invokeHostedTool?: (request: HostedToolInvocation) => Promise<HostedToolResult>;
}

/** One normalized item of a hosted-tool result. */
export interface HostedRecord {
  format: HostedRecordFormat;
  id: string;
  at?: string;
  title: string;
  author?: string;
  kind?: string;
  url?: string;
}

const TOKEN = /\{\{(window_start_epoch|window_end_epoch|window_start_iso|window_end_iso)\}\}/g;

/** Resolve window tokens in registered arguments. Unknown tokens are left as written. */
export function resolveHostedToolArgs(
  args: InformationObject,
  window: CaptureWindow
): InformationObject {
  const values: Record<string, string> = {
    window_start_epoch: String(Math.floor(Date.parse(window.start) / 1000)),
    window_end_epoch: String(Math.floor(Date.parse(window.end) / 1000)),
    window_start_iso: new Date(window.start).toISOString(),
    window_end_iso: new Date(window.end).toISOString(),
  };
  const walk = (value: InformationJson): InformationJson => {
    if (typeof value === 'string') return value.replace(TOKEN, (_m, key: string) => values[key]!);
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object')
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)]));
    return value;
  };
  return walk(args) as InformationObject;
}

function requireInvoke(backend: HostedToolBackend) {
  if (!backend.invokeHostedTool) throw new Error(`hosted_tool_unsupported_backend:${backend.name}`);
  return backend.invokeHostedTool.bind(backend);
}

/** Discover the hosted tools the backend reaches and classify them against the policy. */
export async function discoverHostedTools(
  backend: HostedToolBackend,
  options: { servers?: string[]; policy?: HostedToolPolicy } = {}
): Promise<{ inventory: HostedToolInventory; tools: ClassifiedHostedTool[] }> {
  if (!backend.listHostedTools) throw new Error(`hosted_tool_unsupported_backend:${backend.name}`);
  const policy = options.policy ?? loadHostedToolPolicy();
  const servers = options.servers?.length ? options.servers : policy.discovery_servers;
  const inventory = await backend.listHostedTools({ servers });
  return { inventory, tools: classifyHostedTools(inventory.tools, policy) };
}

/** Raw result of the registered call for a window. */
export async function captureHostedTool(
  access: InformationAccessRoute,
  window: CaptureWindow,
  backend: HostedToolBackend,
  options: { model?: string; policy?: HostedToolPolicy } = {}
): Promise<HostedToolResult> {
  if (access.route !== 'hosted_tool') throw new Error('hosted_tool_route_mismatch');
  const policy = options.policy ?? loadHostedToolPolicy();
  assertAllowedHostedTool(access.tool, policy);
  return requireInvoke(backend)({
    tool: access.tool,
    args: resolveHostedToolArgs(access.args, window),
    effectPatterns: policy.effect_patterns,
    ...(options.model ? { model: options.model } : {}),
  });
}

/**
 * One minimal read of a registered route (policy `probe_overrides`, last 30
 * days for window tokens). Never throws: the outcome is the probe record.
 */
export async function probeHostedToolAccess(
  access: InformationAccessRoute,
  backend: HostedToolBackend,
  options: { model?: string; policy?: HostedToolPolicy; now?: () => Date } = {}
): Promise<InformationAccessProbe> {
  const now = options.now?.() ?? new Date();
  const at = now.toISOString();
  try {
    const policy = options.policy ?? loadHostedToolPolicy();
    const entry = assertAllowedHostedTool(access.tool, policy);
    const window = { start: new Date(now.getTime() - 30 * 86_400_000).toISOString(), end: at };
    const result = await captureHostedTool(
      { ...access, args: { ...access.args, ...(entry.probe_overrides ?? {}) } },
      window,
      backend,
      { ...options, policy }
    );
    // No window: a probe counts everything the read reached, dated or not.
    const records = extractHostedRecords(result, undefined, policy);
    return {
      at,
      status: records.length ? 'ok' : 'empty',
      item_count: records.length,
      content_sha256: result.content_sha256,
    };
  } catch (error) {
    return { at, status: 'failed', error: error instanceof Error ? error.message : String(error) };
  }
}

function textBlocks(content: unknown[]): string[] {
  return content
    .filter((block): block is { type: string; text: string } =>
      Boolean(block && typeof block === 'object' && (block as { type?: string }).type === 'text')
    )
    .map((block) => block.text);
}

function parseLoose(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Date carried by a `YYYYMMDD_` name prefix, read as JST midnight (reports are filed in Japan). */
function namePrefixDate(name: string): string | undefined {
  const match = /^(\d{4})(\d{2})(\d{2})[_\s-]/.exec(name);
  if (!match) return undefined;
  const at = new Date(`${match[1]}-${match[2]}-${match[3]}T00:00:00+09:00`);
  return Number.isFinite(at.getTime()) ? at.toISOString() : undefined;
}

interface ConciseMessage {
  at: string;
  author?: string;
  lines: string[];
}

/** Concise Slack history: `author: [YYYY-MM-DD HH:MM:SS JST]` followed by `> ` quoted lines. */
function parseSlackConcise(body: string): ConciseMessage[] {
  const messages: ConciseMessage[] = [];
  for (const line of body.split('\n')) {
    const header = /^(?:(.*?):\s*)?\[(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) JST\]\s*$/.exec(line);
    if (header) {
      const author = header[1]?.trim();
      messages.push({
        at: new Date(`${header[2]}T${header[3]}+09:00`).toISOString(),
        ...(author ? { author } : {}),
        lines: [],
      });
      continue;
    }
    if (messages.length && line.startsWith('>'))
      messages[messages.length - 1]!.lines.push(line.replace(/^>\s?/, ''));
  }
  return messages;
}

/** First two lines of a Slack message that carry text (mentions and emoji removed). */
function slackTitle(lines: readonly string[]): string {
  const texts = lines
    .map((line) =>
      line
        .replace(/<[!@#][^>]*>/g, '')
        .replace(/:[a-z0-9_+-]+:/g, '')
        .replace(/[*_~`]/g, '')
        .trim()
    )
    .filter((line) => line.length > 1);
  return texts.slice(0, 2).join(' / ').slice(0, 160);
}

interface BoxEntry {
  id?: unknown;
  name?: unknown;
  type?: unknown;
  created_at?: unknown;
  content_created_at?: unknown;
}
interface SlackMessage {
  ts?: unknown;
  text?: unknown;
  user?: unknown;
}
interface ToolPayload {
  entries?: BoxEntry[];
  messages?: SlackMessage[] | string;
}

const optionalText = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

/** Normalize a raw hosted-tool result into records inside the window (deterministic, no model). */
export function extractHostedRecords(
  result: HostedToolResult,
  window: CaptureWindow | undefined,
  policy: HostedToolPolicy = loadHostedToolPolicy()
): HostedRecord[] {
  const { extractor, format } = assertAllowedHostedTool(result.tool, policy);
  const start = window ? Date.parse(window.start) : Number.NEGATIVE_INFINITY;
  const end = window ? Date.parse(window.end) : Number.POSITIVE_INFINITY;
  // Without a window every item counts, undated ones included.
  const inWindow = (at: string | undefined): boolean => {
    if (!at) return !window;
    const ms = Date.parse(at);
    return Number.isFinite(ms) && ms >= start && ms < end;
  };
  const records: HostedRecord[] = [];
  for (const text of textBlocks(result.content)) {
    const parsed = parseLoose(text) as ToolPayload | undefined;
    if (extractor === 'box_entries') {
      // Box connector listings carry no timestamps; the filing date is the name prefix.
      for (const entry of Array.isArray(parsed?.entries) ? parsed.entries : []) {
        const name = String(entry.name ?? '');
        const at =
          optionalText(entry.created_at) ??
          optionalText(entry.content_created_at) ??
          namePrefixDate(name);
        const kind = optionalText(entry.type);
        if (inWindow(at))
          records.push({
            format,
            id: String(entry.id),
            ...(at ? { at } : {}),
            title: name,
            ...(kind ? { kind } : {}),
          });
      }
    } else if (extractor === 'slack_messages') {
      if (Array.isArray(parsed?.messages)) {
        for (const message of parsed.messages) {
          const at = message.ts ? new Date(Number(message.ts) * 1000).toISOString() : undefined;
          const author = optionalText(message.user);
          if (inWindow(at))
            records.push({
              format,
              id: String(message.ts),
              ...(at ? { at } : {}),
              title: slackTitle(String(message.text ?? '').split('\n')),
              ...(author ? { author } : {}),
            });
        }
      } else {
        const body = typeof parsed?.messages === 'string' ? parsed.messages : text;
        for (const message of parseSlackConcise(body))
          if (inWindow(message.at))
            records.push({
              format,
              id: message.at,
              at: message.at,
              title: slackTitle(message.lines),
              ...(message.author ? { author: message.author } : {}),
            });
      }
    } else {
      records.push({ format, id: result.content_sha256.slice(0, 12), title: text.slice(0, 160) });
    }
  }
  return records.sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''));
}
