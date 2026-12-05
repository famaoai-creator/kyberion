/**
 * Ceremony cost: how much of an agent session went to governance bookkeeping.
 *
 * The audit chain already records every completed agent tool call with its time
 * (`claude_code_tool` rows from the session hooks). Each call is credited with the
 * gap since the previous call, capped at `idle_cap_ms`, and shell commands are
 * classified by ceremony-cost-policy.json into ceremony, verification or work.
 * The result is an estimate: a gap includes the agent's thinking before the call,
 * and only hosts whose hooks record tool calls are seen.
 */
import * as path from 'node:path';
import { pathResolver } from '../path-resolver.js';
import { logger } from '../core.js';
import { safeExistsSync, safeReaddir } from '../secure-io.js';
import { defineCatalog } from '../foundation/governed-catalog.js';
import { readJsonLinesSince } from '../storage/jsonl-read.js';
import {
  scannableUnits,
  simpleCommands,
  compileSafeRegex,
} from '../shell/shell-command-normalize.js';
import { SESSION_HOOK_AUDIT_ACTION } from '../provider/session-hook-provenance.js';

export type CeremonyKind = 'ceremony' | 'verification';

export interface CeremonyCategory {
  id: string;
  kind: CeremonyKind;
  command_regex: string[];
  description: string;
}

export interface CeremonyCostPolicy {
  version: string;
  purpose: string;
  idle_cap_ms: number;
  categories: CeremonyCategory[];
}

/** One completed agent tool call. `command` is set for shell calls only. */
export interface AgentToolCall {
  ts: number;
  tool: string;
  command?: string;
}

export interface CeremonyCost {
  tool_calls: number;
  /** Credited time per kind, in ms; `work` is everything that matched no category. */
  ms: Record<CeremonyKind | 'work', number>;
  calls: Record<CeremonyKind | 'work', number>;
  /** ceremony ms / all credited ms (0..1); null when no time was credited. */
  ceremony_share: number | null;
  /** verification ms / all credited ms (0..1); null when no time was credited. */
  verification_share: number | null;
  by_category: Record<string, { calls: number; ms: number }>;
}

const policyCatalog = defineCatalog<CeremonyCostPolicy>({
  id: 'ceremony-cost-policy',
  path: () => pathResolver.knowledge('product/governance/ceremony-cost-policy.json'),
  schema: pathResolver.knowledge('product/schemas/ceremony-cost-policy.schema.json'),
});

export function loadCeremonyCostPolicy(): CeremonyCostPolicy {
  return policyCatalog.load();
}

const regexCache = new Map<string, RegExp | null>();

function compiled(pattern: string): RegExp | null {
  if (!regexCache.has(pattern)) {
    let value: RegExp | null;
    try {
      value = compileSafeRegex(pattern);
    } catch (error) {
      logger.warn(
        `[ceremony-cost] pattern ${JSON.stringify(pattern)} is not a safe regex — the category cannot match it | rewrite it without nested repetition, backreferences or lookarounds | ${
          error instanceof Error ? error.message : String(error)
        }`
      );
      value = null;
    }
    regexCache.set(pattern, value);
  }
  return regexCache.get(pattern) ?? null;
}

/** The first category any simple command of `command` matches, or undefined (work). */
export function classifyCeremonyCommand(
  command: string,
  policy: CeremonyCostPolicy
): CeremonyCategory | undefined {
  const raw = String(command || '')
    .replace(/\r\n/g, '\n')
    .replace(/\\\n/g, ' ');
  const texts: string[] = [];
  for (const unit of scannableUnits(raw)) {
    for (const cmd of simpleCommands(unit)) {
      texts.push([path.basename(cmd.executable), ...cmd.args].join(' '));
    }
  }
  return policy.categories.find((category) =>
    texts.some((text) => category.command_regex.some((pattern) => compiled(pattern)?.test(text)))
  );
}

export function computeCeremonyCost(
  calls: AgentToolCall[],
  policy: CeremonyCostPolicy
): CeremonyCost {
  const sorted = [...calls].filter((call) => Number.isFinite(call.ts)).sort((a, b) => a.ts - b.ts);
  const result: CeremonyCost = {
    tool_calls: sorted.length,
    ms: { ceremony: 0, verification: 0, work: 0 },
    calls: { ceremony: 0, verification: 0, work: 0 },
    ceremony_share: null,
    verification_share: null,
    by_category: {},
  };
  for (let index = 0; index < sorted.length; index += 1) {
    const call = sorted[index];
    const credited = index === 0 ? 0 : Math.min(call.ts - sorted[index - 1].ts, policy.idle_cap_ms);
    const category = call.command ? classifyCeremonyCommand(call.command, policy) : undefined;
    const kind = category?.kind ?? 'work';
    result.ms[kind] += credited;
    result.calls[kind] += 1;
    if (category) {
      const entry = (result.by_category[category.id] ??= { calls: 0, ms: 0 });
      entry.calls += 1;
      entry.ms += credited;
    }
  }
  const total = result.ms.ceremony + result.ms.verification + result.ms.work;
  if (total > 0) {
    result.ceremony_share = result.ms.ceremony / total;
    result.verification_share = result.ms.verification / total;
  }
  return result;
}

function dayToken(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Completed agent tool calls recorded by the session hooks in `[sinceMs, untilMs]`,
 * read from the date-partitioned audit chain. Only structural fields are kept.
 */
export function readAgentToolCalls(sinceMs: number, untilMs: number): AgentToolCall[] {
  const dir = pathResolver.shared('logs/audit');
  if (!safeExistsSync(dir) || !(untilMs >= sinceMs)) return [];
  const days = new Set<string>();
  for (let ms = sinceMs - 86_400_000; ms <= untilMs + 86_400_000; ms += 86_400_000) {
    days.add(dayToken(ms));
  }
  const files = safeReaddir(dir)
    .filter((name) => /^audit-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name))
    .filter((name) => days.has(name.slice(6, 16)))
    .sort();
  const calls: AgentToolCall[] = [];
  for (const name of files) {
    const rows = readJsonLinesSince<Record<string, unknown>>(path.join(dir, name), {
      sinceMs,
      timeOf: (row) => {
        const ms = Date.parse(String(row?.timestamp ?? ''));
        return Number.isFinite(ms) ? ms : undefined;
      },
    });
    for (const row of rows) {
      if (row?.action !== SESSION_HOOK_AUDIT_ACTION.tool) continue;
      const ts = Date.parse(String(row.timestamp ?? ''));
      if (!Number.isFinite(ts) || ts < sinceMs || ts > untilMs) continue;
      const metadata =
        row.metadata && typeof row.metadata === 'object'
          ? (row.metadata as Record<string, unknown>)
          : {};
      const tool = String(metadata.tool ?? row.operation ?? '');
      const command =
        tool === 'Bash' && typeof metadata.command === 'string' ? metadata.command : undefined;
      calls.push({ ts, tool, ...(command ? { command } : {}) });
    }
  }
  return calls;
}
