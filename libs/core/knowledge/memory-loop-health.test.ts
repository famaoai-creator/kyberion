import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as io from '../secure-io.js';
import { pathResolver } from '../path-resolver.js';
import type { KnowledgeUsageAggregateEntry } from './knowledge-usage-aggregate.js';
import {
  computeMemoryLoopHealth,
  formatMemoryLoopHealthDetail,
  formatMemoryLoopHealthLine,
  formatMemoryLoopChannelLine,
  formatMemoryLoopReachLine,
} from './memory-loop-health.js';

const ROOT = pathResolver.sharedTmp(`memory-loop-health-${process.pid}`);
const NOW = new Date('2026-11-10T00:00:00.000Z');
const PRODUCT = 'knowledge/product/evolution/wisdom/generated/mem-A.md';
const PRODUCT_B = 'knowledge/product/evolution/operations/generated/mem-B.md';

function write(relPath: string): void {
  const abs = path.join(ROOT, relPath);
  io.safeMkdir(path.dirname(abs), { recursive: true });
  io.safeWriteFile(abs, '# lesson\n');
}

function entry(
  document_path: string,
  fields: Partial<KnowledgeUsageAggregateEntry>
): KnowledgeUsageAggregateEntry {
  return {
    document_path,
    delivered_count: 0,
    used_count: 0,
    not_used_count: 0,
    occurrences: 1,
    last_seen: NOW.toISOString(),
    ...fields,
  };
}

beforeAll(() => {
  write(PRODUCT);
  write(PRODUCT_B);
  write('knowledge/product/evolution/distill_legacy_2026_01_01.md');
});
afterAll(() => io.safeRmSync(ROOT, { recursive: true, force: true }));

describe('memory loop health', () => {
  it('counts promoted → retrieved → used within the window, ignoring non-promoted docs', () => {
    const health = computeMemoryLoopHealth({
      now: NOW,
      rootDir: ROOT,
      loadAggregate: () => [
        entry(PRODUCT, {
          delivered_count: 3,
          used_count: 1,
          last_delivered_at: '2026-11-09T00:00:00.000Z',
          last_used_at: '2026-11-09T00:00:00.000Z',
        }),
        // Delivered long ago: outside the window.
        entry(PRODUCT_B, { delivered_count: 2, last_delivered_at: '2026-01-01T00:00:00.000Z' }),
        entry('knowledge/product/governance/working-philosophy.md', { delivered_count: 9 }),
      ],
    });
    expect(health).toMatchObject({
      promoted: 2,
      retrieved: 1,
      used: 1,
      window_days: 28,
      loop_status: 'closed',
      retrieval_rate: 0.5,
      utilization_rate: 1,
    });
    expect(health.warning).toBeUndefined();
    expect(health.usage_warning).toBeUndefined();
    expect(health.reach).toBeUndefined();
    expect(formatMemoryLoopHealthLine(health)).toBe(
      'memory_loop: promoted 2 → reachable n/a → retrieved 1 → opened 0 → used 1 (last 28 days)'
    );
    expect(formatMemoryLoopHealthDetail(health)).toBe(
      'memory_loop: promoted 2 → reachable n/a → retrieved 1 → opened 0 → used 1 (last 28 days) [closed; retrieval=50%, utilization=100%]'
    );
    expect(formatMemoryLoopReachLine(health)).toBeUndefined();
  });

  it('reports measured reach and the opened slot as counts only', () => {
    const health = computeMemoryLoopHealth({
      now: NOW,
      rootDir: ROOT,
      reach: { measured: 4, reachable: 3, tagged: 1, titled: 2 },
      loadAggregate: () => [
        entry(PRODUCT, {
          delivered_count: 1,
          last_delivered_at: '2026-11-09T00:00:00.000Z',
          opened_count: 2,
          last_opened_at: '2026-11-09T00:00:00.000Z',
        }),
        // Opened long ago: outside the window.
        entry(PRODUCT_B, { opened_count: 1, last_opened_at: '2026-01-01T00:00:00.000Z' }),
      ],
    });
    expect(health.opened).toBe(1);
    expect(health.reach).toEqual({
      measured: 4,
      reachable: 3,
      tagged: 1,
      titled: 2,
      reach_rate: 0.75,
      tag_coverage: 0.25,
      title_coverage: 0.5,
    });
    expect(formatMemoryLoopHealthLine(health)).toBe(
      'memory_loop: promoted 2 → reachable 3 → retrieved 1 → opened 1 → used 0 (last 28 days)'
    );
    expect(formatMemoryLoopReachLine(health)).toBe(
      'memory_loop_reach: reachable 3/4, tagged 1/4, titled 2/4 (product/public promoted lane)'
    );
    // Public surface: counts only, never a record path.
    expect(JSON.stringify(health)).not.toContain('knowledge/');
  });

  it('warns (without failing) when promoted records never reach a context pack', () => {
    const health = computeMemoryLoopHealth({ now: NOW, rootDir: ROOT, loadAggregate: () => [] });
    expect(health).toMatchObject({
      promoted: 2,
      retrieved: 0,
      opened: 0,
      used: 0,
      loop_status: 'delivery_open',
      retrieval_rate: 0,
      utilization_rate: 0,
    });
    expect(health.warning).toMatch(/^memory loop open — 2 promoted record\(s\)/);
    expect(health.usage_warning).toBeUndefined();
  });

  it('emits usage_warning when records are retrieved but none are reported used', () => {
    const health = computeMemoryLoopHealth({
      now: NOW,
      rootDir: ROOT,
      loadAggregate: () => [
        entry(PRODUCT, {
          delivered_count: 2,
          used_count: 0,
          last_delivered_at: '2026-11-09T00:00:00.000Z',
        }),
      ],
    });
    expect(health).toMatchObject({
      promoted: 2,
      retrieved: 1,
      used: 0,
      loop_status: 'usage_open',
      retrieval_rate: 0.5,
      utilization_rate: 0,
    });
    expect(health.warning).toBeUndefined();
    expect(health.usage_warning).toMatch(/^memory loop usage unmeasured — 1 promoted record\(s\)/);
  });

  it('stays quiet when nothing has been promoted', () => {
    const empty = pathResolver.sharedTmp(`memory-loop-health-empty-${process.pid}`);
    const health = computeMemoryLoopHealth({ now: NOW, rootDir: empty, loadAggregate: () => [] });
    expect(health).toMatchObject({
      promoted: 0,
      retrieved: 0,
      used: 0,
      loop_status: 'idle',
      retrieval_rate: 0,
      utilization_rate: 0,
    });
    expect(health.warning).toBeUndefined();
    expect(health.usage_warning).toBeUndefined();
  });

  it('keeps confirmed and worker-reported use as separate channels (counts only)', () => {
    const health = computeMemoryLoopHealth({
      now: NOW,
      rootDir: ROOT,
      loadAggregate: () => [
        // Confirmed by a person only.
        entry(PRODUCT, {
          delivered_count: 1,
          used_count: 1,
          confirmed_used_count: 1,
          last_delivered_at: '2026-11-09T00:00:00.000Z',
          last_used_at: '2026-11-09T00:00:00.000Z',
        }),
        // Reported by a worker.
        entry(PRODUCT_B, {
          delivered_count: 1,
          used_count: 2,
          last_delivered_at: '2026-11-09T00:00:00.000Z',
          last_used_at: '2026-11-09T00:00:00.000Z',
        }),
      ],
      directSessions: {
        delivered: 5,
        opened: 3,
        confirmed_used: 1,
        prompts_considered: 7,
        prompts_injected: 4,
        p95_ms: 300,
      },
    });
    expect(health).toMatchObject({ used: 2, worker_reported_used: 1 });
    expect(formatMemoryLoopChannelLine(health)).toBe(
      'memory_loop_channel: direct sessions: delivered 5 → opened 3 → confirmed used 1 (prompts considered 7, injected 4, p95 300 ms); worker reports: used 1'
    );
    expect(JSON.stringify(health)).not.toContain('knowledge/');
  });
});
