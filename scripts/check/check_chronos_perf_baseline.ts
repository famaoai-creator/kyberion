#!/usr/bin/env node

/* CE-08: browser-dependent performance evidence. It is intentionally outside
 * the normal validate chain; Chronos schedule/PR jobs invoke it explicitly. */
/* eslint-disable no-restricted-imports -- The perf gate needs a long-lived local Next server; safeExec is synchronous and cannot provide a lifecycle handle. */
import { spawn, type ChildProcess } from 'node:child_process';
import { chromium, type Page } from 'playwright';
import { withExecutionContext } from '@agent/core/authority';
import { pathResolver } from '@agent/core/path-resolver';
import { safeWriteFile } from '@agent/core/secure-io';
import { nowIso } from '@agent/core/foundation';
import { isWindows } from '@agent/core/platform-facts';
import { defineScript, isDirectScript, ScriptExitError } from '../lib/harness.js';

export interface ChronosPerfSample {
  url: string;
  avg_fps: number;
  median_fps: number;
  fps_runs: number[];
  p50_frame_ms: number | null;
  p95_frame_ms: number | null;
  js_heap_mib: number | null;
  heap_samples_mib: number[];
  sampled_at: string;
}

export interface ChronosPerfReport {
  schema: 'ce-08-chronos-perf/v1';
  thresholds: { min_fps: number; max_heap_mib: number };
  measurement: { iterations: number; warmup_ms: number; duration_ms: number };
  samples: ChronosPerfSample[];
  passed: boolean;
  generated_at: string;
}

export function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function percentile(values: readonly number[], ratio: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1));
  return sorted[index]!;
}

type RafMeasurement = {
  frames: number;
  elapsed: number;
  heap: number | null;
  frame_times_ms: number[];
};

async function measureRaf(page: Page, durationMs: number): Promise<RafMeasurement> {
  const duration = Math.max(0, Math.trunc(durationMs));
  return (await page.evaluate(`(async () => {
    const duration = ${duration};
    const start = performance.now();
    let frames = 0;
    let previous = start;
    const frameTimes = [];
    await new Promise((resolve) => {
      const tick = () => {
        const now = performance.now();
        frames += 1;
        frameTimes.push(now - previous);
        previous = now;
        if (now - start >= duration) resolve();
        else requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    const memory = performance.memory;
    return {
      frames,
      elapsed: Math.max(1, performance.now() - start),
      heap: memory?.usedJSHeapSize || null,
      frame_times_ms: frameTimes,
    };
  })()`)) as RafMeasurement;
}

export async function sampleChronosPage(
  page: Page,
  url: string,
  durationMs = 1_000,
  options: { iterations?: number; warmupMs?: number } = {}
): Promise<ChronosPerfSample> {
  const iterations = Math.max(1, Math.trunc(options.iterations ?? 5));
  const warmupMs = Math.max(0, Math.trunc(options.warmupMs ?? 500));
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  if (warmupMs > 0) await measureRaf(page, warmupMs);
  const runs = [] as RafMeasurement[];
  for (let index = 0; index < iterations; index += 1) runs.push(await measureRaf(page, durationMs));
  const fpsRuns = runs.map((run) => round2((run.frames * 1000) / run.elapsed));
  const heapRuns = runs
    .map((run) => run.heap)
    .filter((heap): heap is number => heap != null)
    .map((heap) => round2(heap / 1024 / 1024));
  const frameTimes = runs.flatMap((run) => run.frame_times_ms);
  const meanFps = fpsRuns.reduce((sum, fps) => sum + fps, 0) / fpsRuns.length;
  return {
    url,
    avg_fps: round2(meanFps),
    median_fps: round2(median(fpsRuns) ?? 0),
    fps_runs: fpsRuns,
    p50_frame_ms: percentile(frameTimes, 0.5),
    p95_frame_ms: percentile(frameTimes, 0.95),
    js_heap_mib: heapRuns.length ? Math.max(...heapRuns) : null,
    heap_samples_mib: heapRuns,
    sampled_at: nowIso(),
  };
}

function arg(argv: string[], name: string, fallback: string): string {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
}

export function positiveIntegerArg(argv: string[], name: string, fallback: number): number {
  const value = Number(arg(argv, name, String(fallback)));
  if (!Number.isFinite(value) || value < 1) return fallback;
  return Math.trunc(value);
}

export function nonNegativeIntegerArg(argv: string[], name: string, fallback: number): number {
  const value = Number(arg(argv, name, String(fallback)));
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.trunc(value);
}

function startServer(port: string, onSpawnError: (error: Error) => void): ChildProcess {
  // The operations console (former Chronos) is served by Concierge under /ops;
  // the local-operator listener attests loopback and the escape hatch admits
  // this headless browser without a sign-in, for this measurement only.
  const child = spawn(
    'pnpm',
    ['--dir', 'presence/displays/concierge', 'local:start', '--port', port],
    {
      stdio: 'ignore',
      detached: !isWindows(),
      env: {
        ...process.env,
        NODE_ENV: 'production',
        KYBERION_CONCIERGE_ALLOW_ANONYMOUS_LOOPBACK: '1',
      },
    }
  );
  child.once('error', onSpawnError);
  return child;
}

function stopServer(server: ChildProcess): void {
  if (isWindows() || server.pid === undefined) {
    server.kill('SIGTERM');
    return;
  }
  try {
    process.kill(-server.pid, 'SIGTERM');
  } catch {
    server.kill('SIGTERM');
  }
}

async function waitFor(url: string, spawnError: () => Error | undefined): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const startupError = spawnError();
    if (startupError) {
      throw new ScriptExitError(1, `Chronos server failed to start: ${startupError.message}`);
    }
    try {
      const response = await fetch(url);
      if (response.status < 500) return;
    } catch {
      // server is still starting
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new ScriptExitError(1, `Chronos did not become ready at ${url}`);
}

export async function runChronosPerfBaseline(argv: string[] = []): Promise<ChronosPerfReport> {
  const port = arg(argv, '--port', '3318');
  const baseUrl = arg(argv, '--url', `http://127.0.0.1:${port}`);
  const minFps = Number(arg(argv, '--min-fps', '55'));
  const maxHeap = Number(arg(argv, '--max-heap-mib', '120'));
  const iterations = positiveIntegerArg(argv, '--samples', 5);
  const warmupMs = nonNegativeIntegerArg(argv, '--warmup-ms', 500);
  const ownedServer = argv.indexOf('--no-start') < 0;
  let serverSpawnError: Error | undefined;
  const server = ownedServer
    ? startServer(port, (error) => {
        serverSpawnError = error;
      })
    : undefined;
  try {
    await waitFor(baseUrl, () => serverSpawnError);
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ reducedMotion: 'reduce' });
      const paths = ['/ops', '/ops?section=operations', '/ops?section=deliverables'];
      const samples = [] as ChronosPerfSample[];
      for (const pathname of paths)
        samples.push(
          await sampleChronosPage(page, `${baseUrl}${pathname}`, 1_000, {
            iterations,
            warmupMs,
          })
        );
      const report: ChronosPerfReport = {
        schema: 'ce-08-chronos-perf/v1',
        thresholds: { min_fps: minFps, max_heap_mib: maxHeap },
        measurement: { iterations, warmup_ms: warmupMs, duration_ms: 1_000 },
        samples,
        passed: samples.every(
          (sample) =>
            sample.median_fps >= minFps &&
            (sample.js_heap_mib == null || sample.js_heap_mib <= maxHeap)
        ),
        generated_at: nowIso(),
      };
      // Assume the script's own role for its one write: run as a pipeline step
      // (schedule ce-chronos-perf) the child inherits the runner's role
      // instead of deriving it from this file name.
      withExecutionContext(CHRONOS_PERF_ROLE, () =>
        safeWriteFile(
          pathResolver.shared(CHRONOS_PERF_REPORT),
          `${JSON.stringify(report, null, 2)}\n`
        )
      );
      return report;
    } finally {
      await browser.close();
    }
  } finally {
    if (ownedServer && server) stopServer(server);
  }
}

/** Authority role whose only write scope is the report below. */
export const CHRONOS_PERF_ROLE = 'check_chronos_perf_baseline';
export const CHRONOS_PERF_REPORT = 'observability/chronos/ce-08-perf-baseline.json';

export const runCheckChronosPerf = defineScript({
  name: 'check:chronos-perf',
  flags: [],
  async run(context) {
    const report = await runChronosPerfBaseline(context.argv);
    context.print(report);
    if (!report.passed) {
      throw new ScriptExitError(
        1,
        `Chronos performance thresholds were not met: ${report.samples
          .filter(
            (sample) =>
              sample.median_fps < report.thresholds.min_fps ||
              (sample.js_heap_mib != null && sample.js_heap_mib > report.thresholds.max_heap_mib)
          )
          .map(
            (sample) =>
              `${sample.url} (median_fps=${sample.median_fps}, runs=${sample.fps_runs.join('/')}, heap_mib=${sample.js_heap_mib ?? 'n/a'})`
          )
          .join('; ')}`
      );
    }
    return report;
  },
});

if (
  isDirectScript(import.meta.url, 'check_chronos_perf_baseline.ts') ||
  isDirectScript(import.meta.url, 'check_chronos_perf_baseline.js')
)
  void runCheckChronosPerf();
