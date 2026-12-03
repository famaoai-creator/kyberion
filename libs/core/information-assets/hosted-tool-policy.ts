/**
 * Hosted tool policy: which hosted tools (MCP connectors a reasoning backend
 * reaches through its own login) Kyberion may discover, probe and read, and the
 * record format each one is normalized into. Data, not code:
 * knowledge/product/governance/hosted-tool-policy.json.
 */
import * as path from 'node:path';
import { pathResolver } from '../path-resolver.js';
import { defineCatalog } from '../foundation/governed-catalog.js';
import type { InformationObject } from './types.js';
import {
  classifyHostedToolEffect,
  type HostedToolEffect,
  type HostedToolEffectPatterns,
} from '../provider/hosted-tool-effect.js';

export type HostedRecordFormat = 'message' | 'file_entry' | 'record';
export type HostedToolExtractor = 'slack_messages' | 'box_entries' | 'raw';

export interface HostedToolPolicyEntry {
  tool: string;
  access: 'read';
  format: HostedRecordFormat;
  extractor: HostedToolExtractor;
  /** Argument overrides that make a probe read at most one item. */
  probe_overrides?: InformationObject;
}

export interface HostedToolPolicy {
  version: number;
  description?: string;
  discovery_servers: string[];
  /** Tool-name verb patterns; writes and unclassified tools are denied where a runtime cannot grant one tool. */
  effect_patterns: HostedToolEffectPatterns;
  record_formats: Record<HostedRecordFormat, string>;
  tools: HostedToolPolicyEntry[];
}

export function loadHostedToolPolicy(): HostedToolPolicy {
  return defineCatalog<HostedToolPolicy>({
    id: 'hosted-tool-policy',
    path: path.join(pathResolver.rootDir(), 'knowledge/product/governance/hosted-tool-policy.json'),
    schema: path.join(
      pathResolver.rootDir(),
      'knowledge/product/schemas/hosted-tool-policy.schema.json'
    ),
  }).load();
}

/** The policy entry of a listed read tool; throws for any tool the policy does not list. */
export function assertAllowedHostedTool(
  tool: string,
  policy: HostedToolPolicy = loadHostedToolPolicy()
): HostedToolPolicyEntry {
  const entry = policy.tools.find((candidate) => candidate.tool === tool);
  if (!entry || entry.access !== 'read') throw new Error(`hosted_tool_not_allowed:${tool}`);
  return entry;
}

export interface ClassifiedHostedTool {
  name: string;
  server: string;
  status: 'allowed_read' | 'not_listed';
  /** Read / write by name; `unknown` is treated as a write. */
  effect: HostedToolEffect;
  format?: HostedRecordFormat;
}

/** Discovered tools against the policy: listed read tools and everything else. */
export function classifyHostedTools(
  tools: ReadonlyArray<{ name: string; server: string }>,
  policy: HostedToolPolicy
): ClassifiedHostedTool[] {
  return tools.map((tool) => {
    const entry = policy.tools.find((candidate) => candidate.tool === tool.name);
    const prefix = `mcp__${tool.server}__`;
    const effect = classifyHostedToolEffect(
      tool.name.startsWith(prefix)
        ? tool.name.slice(prefix.length)
        : (tool.name.split('__').pop() ?? tool.name),
      policy.effect_patterns
    );
    return entry
      ? { ...tool, status: 'allowed_read' as const, effect, format: entry.format }
      : { ...tool, status: 'not_listed' as const, effect };
  });
}
