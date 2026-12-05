/**
 * Memory loop health (D8 / MEMORY_LOOP_CLOSURE M1).
 *
 * promoted → reachable → retrieved → opened → used, over a time window:
 *   - promoted: promoted records on disk (`isPromotedKnowledgePath`) for the
 *     product/public lanes plus each listed tenant's evolution lane;
 *   - reachable: title-cue reachability — product/public promoted records a
 *     probe built from their own title cue would deliver
 *     (`measurePromotedKnowledgeReach`). It is a floor, not findability: it
 *     cannot show the effect of tags or how task-shaped queries rank a record.
 *     Measured only when the caller passes `reach` (the weekly curation
 *     report does; cheap callers leave it unmeasured);
 *   - retrieved: distinct promoted records delivered — included in a context
 *     pack (`recordKnowledgeDelivery` → usage aggregate `last_delivered_at`)
 *     — within the window;
 *   - opened: distinct promoted records their recipient opened (usage
 *     aggregate `opened_count` / `last_opened_at`, written by
 *     `recordKnowledgeOpened`: the direct-session Read hook and Codex shell
 *     reads) within the window. Opening is never using;
 *   - used: distinct promoted records reported or confirmed as used
 *     (`last_used_at`) within the window, over every channel.
 *
 * Per-channel detail (advisory, counts only): `direct_sessions` is prompt-time
 * recall into direct host sessions (host-session-recall.ts session ledgers:
 * delivered → opened → used a person confirmed in `kyberion done`). Its
 * deliveries are already inside `retrieved` (same usage aggregate); the
 * channel line only shows how much of it came from direct sessions.
 * `worker_reported_used` is the other channel: records whose use a worker or
 * operator reported (`record-evidence --knowledge-used`,
 * `dot_cite_knowledge_used`, `knowledge cite`) rather than a person confirmed.
 *
 * Counts only: no record path, title or tenant appears in the result, so it
 * is safe for public surfaces.
 *
 * Reads the KP-05 usage aggregates only (read-only, deterministic). Warnings
 * — advisory, never a gate — are attached when records exist but none reach
 * context packs (`warning`) or when retrieved records are never cited (`usage_warning`).
 */
import * as path from 'node:path';
import * as pathResolver from '../path-resolver.js';
import { safeExistsSync, safeReaddir } from '../secure-io.js';
import { loadKnowledgeUsageAggregate } from './knowledge-feedback-loop.js';
import type { KnowledgeUsageAggregateEntry } from './knowledge-usage-aggregate.js';
import type { HostSessionRecallChannel } from './host-session-recall.js';
import {
  isPromotedKnowledgePath,
  type PromotedKnowledgeReach,
} from './promoted-knowledge-retrieval.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const KINDS = ['wisdom', 'operations', 'patterns', 'templates'] as const;
export const MEMORY_LOOP_DEFAULT_WINDOW_DAYS = 28;

export type MemoryLoopStatus = 'idle' | 'delivery_open' | 'usage_open' | 'closed';

/** Reach of the product/public promoted lane (counts and rates only). */
export interface MemoryLoopReach extends PromotedKnowledgeReach {
  /** reachable / measured. */
  reach_rate: number;
  /** tagged / measured. */
  tag_coverage: number;
  /** titled / measured. */
  title_coverage: number;
}

export interface MemoryLoopHealth {
  window_days: number;
  window_start: string;
  promoted: number;
  /** Present only when reach was measured (see `ComputeMemoryLoopHealthOptions.reach`). */
  reach?: MemoryLoopReach;
  retrieved: number;
  /** Opened promoted records in the window (never counted as used). */
  opened: number;
  used: number;
  /** Of the used channels: records whose use was reported by a worker, not confirmed by a person. */
  worker_reported_used?: number;
  loop_status: MemoryLoopStatus;
  retrieval_rate: number;
  utilization_rate: number;
  /** Advisory: present when promoted > 0 and retrieved === 0 in the window. */
  warning?: string;
  /** Advisory: present when retrieved > 0 and used === 0 in the window. */
  usage_warning?: string;
  /** Direct-session channel (prompt-time recall); present only when measured. */
  direct_sessions?: HostSessionRecallChannel;
}

export interface ComputeMemoryLoopHealthOptions {
  now?: Date;
  windowDays?: number;
  /** Tenants whose own evolution lane and usage aggregate are included. */
  tenants?: string[];
  /** Test seam: repo root containing a fixture `knowledge/`. */
  rootDir?: string;
  /** Test seam: aggregate loader (defaults to the KP-05 loader). */
  loadAggregate?: (tenantSlug?: string) => KnowledgeUsageAggregateEntry[];
  /** Pre-measured reach (`measurePromotedKnowledgeReach`); omitted = unmeasured. */
  reach?: PromotedKnowledgeReach;
  /** Pre-measured direct-session channel (`summarizeHostSessionRecall`); omitted = unmeasured. */
  directSessions?: HostSessionRecallChannel;
}

function countMarkdown(knowledgeBase: string, relativeDir: string): number {
  const dir = path.join(knowledgeBase, relativeDir);
  try {
    if (!safeExistsSync(dir)) return 0;
    return safeReaddir(dir).filter((name) =>
      isPromotedKnowledgePath(`knowledge/${relativeDir}/${name}`)
    ).length;
  } catch {
    // A lane the caller may not list contributes nothing (fail-open).
    return 0;
  }
}

function countPromotedRecords(knowledgeBase: string, tenants: string[]): number {
  let total = 0;
  for (const kind of KINDS) {
    total += countMarkdown(knowledgeBase, `product/evolution/${kind}/generated`);
    total += countMarkdown(knowledgeBase, `public/common/${kind}/generated`);
    for (const tenant of tenants) {
      total += countMarkdown(knowledgeBase, `confidential/${tenant}/evolution/${kind}`);
    }
  }
  return total;
}

function withinWindow(at: string | undefined, startMs: number): boolean {
  const parsed = at ? Date.parse(at) : NaN;
  return Number.isFinite(parsed) && parsed >= startMs;
}

function roundRate(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Math.round((numerator / denominator) * 1000) / 1000;
}

function deriveLoopStatus(
  promoted: number,
  retrievedCount: number,
  usedCount: number
): MemoryLoopStatus {
  if (promoted === 0) return 'idle';
  if (retrievedCount === 0) return 'delivery_open';
  if (usedCount === 0) return 'usage_open';
  return 'closed';
}

function toMemoryLoopReach(reach: PromotedKnowledgeReach): MemoryLoopReach {
  return {
    measured: reach.measured,
    reachable: reach.reachable,
    tagged: reach.tagged,
    titled: reach.titled,
    reach_rate: roundRate(reach.reachable, reach.measured),
    tag_coverage: roundRate(reach.tagged, reach.measured),
    title_coverage: roundRate(reach.titled, reach.measured),
  };
}

export function computeMemoryLoopHealth(
  options: ComputeMemoryLoopHealthOptions = {}
): MemoryLoopHealth {
  const now = options.now ?? new Date();
  const windowDays = options.windowDays ?? MEMORY_LOOP_DEFAULT_WINDOW_DAYS;
  const startMs = now.getTime() - windowDays * MS_PER_DAY;
  const tenants = options.tenants ?? [];
  const knowledgeBase = options.rootDir
    ? path.join(options.rootDir, 'knowledge')
    : pathResolver.knowledge();
  const load =
    options.loadAggregate ??
    ((tenantSlug?: string) =>
      loadKnowledgeUsageAggregate(
        tenantSlug ? { tier: 'confidential', tenant_slug: tenantSlug } : undefined
      ));

  const retrieved = new Set<string>();
  const opened = new Set<string>();
  const used = new Set<string>();
  const workerReported = new Set<string>();
  for (const tenant of [undefined, ...tenants]) {
    let entries: KnowledgeUsageAggregateEntry[];
    try {
      entries = load(tenant);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!isPromotedKnowledgePath(entry.document_path)) continue;
      const key = `${tenant ?? ''}:${entry.document_path}`;
      const deliveredAt =
        entry.last_delivered_at ?? (entry.delivered_count > 0 ? entry.last_seen : undefined);
      const usedAt = entry.last_used_at ?? (entry.used_count > 0 ? entry.last_seen : undefined);
      if (entry.delivered_count > 0 && withinWindow(deliveredAt, startMs)) retrieved.add(key);
      if ((entry.opened_count ?? 0) > 0 && withinWindow(entry.last_opened_at, startMs))
        opened.add(key);
      if (entry.used_count > 0 && withinWindow(usedAt, startMs)) {
        used.add(key);
        if (entry.used_count > (entry.confirmed_used_count ?? 0)) workerReported.add(key);
      }
    }
  }

  const promoted = countPromotedRecords(knowledgeBase, tenants);
  const retrievedCount = retrieved.size;
  const usedCount = used.size;
  const loopStatus = deriveLoopStatus(promoted, retrievedCount, usedCount);
  const health: MemoryLoopHealth = {
    window_days: windowDays,
    window_start: new Date(startMs).toISOString(),
    promoted,
    ...(options.reach ? { reach: toMemoryLoopReach(options.reach) } : {}),
    retrieved: retrievedCount,
    opened: opened.size,
    used: usedCount,
    worker_reported_used: workerReported.size,
    loop_status: loopStatus,
    retrieval_rate: roundRate(retrievedCount, promoted),
    utilization_rate: roundRate(usedCount, retrievedCount),
    ...(options.directSessions ? { direct_sessions: { ...options.directSessions } } : {}),
  };
  if (promoted > 0 && retrievedCount === 0) {
    health.warning =
      `memory loop open — ${promoted} promoted record(s), none retrieved into a context pack in the last ${windowDays} day(s)` +
      ' | next: check findRelevantPromotedKnowledge results and knowledge-slices excludes' +
      ' | evidence: KP-05 usage aggregate (runtime/feedback-loop/knowledge-usage)';
  } else if (retrievedCount > 0 && usedCount === 0) {
    health.usage_warning =
      `memory loop usage unmeasured — ${retrievedCount} promoted record(s) delivered, none reported used in the last ${windowDays} day(s)` +
      ' | next: report used refs via dot_cite_knowledge_used or mission record-evidence --knowledge-used;' +
      ' in direct sessions, confirm the lessons that helped with the person in `kyberion done --lessons-used <n>`' +
      ' | evidence: KP-05 usage aggregate (runtime/feedback-loop/knowledge-usage)';
  }
  return health;
}

/**
 * One report line: `promoted N → reachable N → retrieved N → opened N → used N (window Dd)`.
 * `reachable n/a` when reach was not measured.
 */
export function formatMemoryLoopHealthLine(health: MemoryLoopHealth): string {
  const reachable = health.reach ? String(health.reach.reachable) : 'n/a';
  return `memory_loop: promoted ${health.promoted} → reachable ${reachable} → retrieved ${health.retrieved} → opened ${health.opened ?? 0} → used ${health.used} (last ${health.window_days} days)`;
}

/** Reach detail line (counts only): `reachable R/M, tagged T/M, titled N/M`. */
export function formatMemoryLoopReachLine(health: MemoryLoopHealth): string | undefined {
  const reach = health.reach;
  if (!reach) return undefined;
  return `memory_loop_reach: reachable ${reach.reachable}/${reach.measured}, tagged ${reach.tagged}/${reach.measured}, titled ${reach.titled}/${reach.measured} (product/public promoted lane)`;
}

/**
 * Channel line (counts only): `direct sessions: delivered N → opened O →
 * confirmed used U (prompts considered C, injected I, p95 E ms); worker
 * reports: used W`. Confirmed (a person, in `kyberion done`) and
 * worker-reported use stay separate channels.
 */
export function formatMemoryLoopChannelLine(health: MemoryLoopHealth): string | undefined {
  const channel = health.direct_sessions;
  if (!channel) return undefined;
  return `memory_loop_channel: direct sessions: delivered ${channel.delivered} → opened ${channel.opened ?? 0} → confirmed used ${channel.confirmed_used ?? 0} (prompts considered ${channel.prompts_considered}, injected ${channel.prompts_injected}, p95 ${channel.p95_ms} ms); worker reports: used ${health.worker_reported_used ?? 0}`;
}

/** Detailed multi-part summary including status and retrieval/utilization rates. */
export function formatMemoryLoopHealthDetail(health: MemoryLoopHealth): string {
  const retrievalPct = Math.round(health.retrieval_rate * 100);
  const utilizationPct = Math.round(health.utilization_rate * 100);
  return `${formatMemoryLoopHealthLine(health)} [${health.loop_status}; retrieval=${retrievalPct}%, utilization=${utilizationPct}%]`;
}
