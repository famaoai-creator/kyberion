/**
 * Browser-bridge readiness diagnostics for the operator CLI.
 *
 * The extension does not need a long-running Kyberion daemon: Chrome launches
 * the native host on demand and the host pulls this checkout's mailbox. What
 * fails in dogfood is almost always (1) the host bound to another
 * KYBERION_ROOT, or (2) the extension service worker asleep so nothing polls
 * this checkout. A heartbeat written on every successful `poll_requests`
 * lets the CLI tell those apart without reading files outside the repo.
 */
import path from 'node:path';
import { pathResolver } from '@agent/core/path-resolver';
import { assertSafeRepositoryPath, safeExistsSync, safeMkdir } from '@agent/core/secure-io';
import { readJsonIfPresent, writeJson } from '@agent/core/foundation/json';
import { BROWSER_BRIDGE_MAILBOX_ROOT } from './browser-bridge-mailbox.js';

export const BROWSER_BRIDGE_HOST_HEARTBEAT_KIND = 'browser-bridge-host-heartbeat.v1' as const;

/** Stale if the extension has not polled this checkout within this window. */
export const BROWSER_BRIDGE_HOST_HEARTBEAT_STALE_MS = 90_000;

export interface BrowserBridgeHostHeartbeat {
  kind: typeof BROWSER_BRIDGE_HOST_HEARTBEAT_KIND;
  polled_at: string;
  root: string;
  host_pid?: number;
  source?: 'poll_requests' | 'watch_mailbox';
}

export type BrowserBridgeReadinessSeverity = 'ok' | 'warn' | 'fail';

export interface BrowserBridgeReadinessCheck {
  id: string;
  severity: BrowserBridgeReadinessSeverity;
  summary: string;
  next?: string;
  evidence?: Record<string, unknown>;
}

export interface BrowserBridgeReadinessReport {
  status: BrowserBridgeReadinessSeverity;
  checkout_root: string;
  host_js_present: boolean;
  heartbeat: BrowserBridgeHostHeartbeat | null;
  checks: BrowserBridgeReadinessCheck[];
  next_steps: string[];
}

function heartbeatPath(): string {
  return assertSafeRepositoryPath(
    pathResolver.rootResolve(
      path.posix.join(BROWSER_BRIDGE_MAILBOX_ROOT, 'personal', 'shared', '_host-heartbeat.json')
    ),
    { allowMissingLeaf: true }
  );
}

function hostJsPath(): string {
  return assertSafeRepositoryPath(
    pathResolver.rootResolve('dist/scripts/browser/browser_bridge_host.js'),
    { allowMissingLeaf: true }
  );
}

function installScriptPath(): string {
  return assertSafeRepositoryPath(
    pathResolver.rootResolve('tools/adf-replay-extension/native-host/install.sh'),
    { allowMissingLeaf: true }
  );
}

function worst(
  a: BrowserBridgeReadinessSeverity,
  b: BrowserBridgeReadinessSeverity
): BrowserBridgeReadinessSeverity {
  const rank = { ok: 0, warn: 1, fail: 2 } as const;
  return rank[a] >= rank[b] ? a : b;
}

/** Native host writes this on every successful mailbox poll for this checkout. */
export function touchBrowserBridgeHostHeartbeat(
  input: { source?: BrowserBridgeHostHeartbeat['source']; now?: Date; root?: string } = {}
): BrowserBridgeHostHeartbeat {
  const now = input.now ?? new Date();
  const record: BrowserBridgeHostHeartbeat = {
    kind: BROWSER_BRIDGE_HOST_HEARTBEAT_KIND,
    polled_at: now.toISOString(),
    root: input.root ?? pathResolver.rootDir(),
    host_pid: process.pid,
    ...(input.source ? { source: input.source } : { source: 'poll_requests' }),
  };
  const file = heartbeatPath();
  safeMkdir(path.dirname(file), { recursive: true });
  writeJson(file, record);
  return record;
}

export function loadBrowserBridgeHostHeartbeat(): BrowserBridgeHostHeartbeat | null {
  const raw = readJsonIfPresent<BrowserBridgeHostHeartbeat>(heartbeatPath());
  if (!raw || raw.kind !== BROWSER_BRIDGE_HOST_HEARTBEAT_KIND) return null;
  if (typeof raw.polled_at !== 'string' || typeof raw.root !== 'string') return null;
  return raw;
}

export function diagnoseBrowserBridgeReadiness(
  options: { now?: Date; staleMs?: number } = {}
): BrowserBridgeReadinessReport {
  const now = options.now ?? new Date();
  const staleMs = options.staleMs ?? BROWSER_BRIDGE_HOST_HEARTBEAT_STALE_MS;
  const checkoutRoot = pathResolver.rootDir();
  const checks: BrowserBridgeReadinessCheck[] = [];

  const hostJs = hostJsPath();
  const hostJsPresent = safeExistsSync(hostJs);
  if (!hostJsPresent) {
    checks.push({
      id: 'host_js',
      severity: 'fail',
      summary: 'browser_bridge_host.js is not built in this checkout',
      next: 'Run `pnpm build` (or build the browser host) in this checkout, then retarget the native host.',
      evidence: { path: hostJs },
    });
  } else {
    checks.push({
      id: 'host_js',
      severity: 'ok',
      summary: 'Native host script is present for this checkout',
      evidence: { path: hostJs },
    });
  }

  const installScript = installScriptPath();
  if (!safeExistsSync(installScript)) {
    checks.push({
      id: 'install_script',
      severity: 'warn',
      summary: 'native-host install.sh missing — cannot retarget from this checkout',
      evidence: { path: installScript },
    });
  } else {
    checks.push({
      id: 'install_script',
      severity: 'ok',
      summary: 'native-host install.sh is available',
    });
  }

  const heartbeat = loadBrowserBridgeHostHeartbeat();
  if (!heartbeat) {
    checks.push({
      id: 'heartbeat',
      severity: 'fail',
      summary: 'No extension poll heartbeat in this checkout',
      next: 'Open the Kyberion Side Panel in Chrome (keeps the service worker warm), confirm the native host KYBERION_ROOT matches this checkout (`host-retarget` if not), then retry.',
      evidence: {
        expected_path: heartbeatPath(),
        meaning:
          'Chrome launches the host on demand; a missing heartbeat usually means the extension is asleep or the host is bound to another checkout.',
      },
    });
  } else {
    const ageMs = Math.max(0, now.getTime() - Date.parse(heartbeat.polled_at));
    const rootMatches = path.resolve(heartbeat.root) === path.resolve(checkoutRoot);
    if (!rootMatches) {
      checks.push({
        id: 'heartbeat_root',
        severity: 'fail',
        summary: 'Host heartbeat root does not match this CLI checkout',
        next: `Retarget the native host to this checkout (host-retarget), fully quit Chrome if the host manifest changed, reopen the Side Panel.`,
        evidence: { heartbeat_root: heartbeat.root, checkout_root: checkoutRoot, age_ms: ageMs },
      });
    } else if (ageMs > staleMs) {
      checks.push({
        id: 'heartbeat_stale',
        severity: 'warn',
        summary: `Extension last polled this checkout ${Math.round(ageMs / 1000)}s ago`,
        next: 'Open the Side Panel (or trigger any bridge action) so the service worker resumes fast poll, then retry the CLI step.',
        evidence: { polled_at: heartbeat.polled_at, age_ms: ageMs, stale_ms: staleMs },
      });
    } else {
      checks.push({
        id: 'heartbeat',
        severity: 'ok',
        summary: 'Extension recently polled this checkout via the native host',
        evidence: {
          polled_at: heartbeat.polled_at,
          age_ms: ageMs,
          source: heartbeat.source ?? null,
        },
      });
    }
  }

  let status: BrowserBridgeReadinessSeverity = 'ok';
  for (const check of checks) status = worst(status, check.severity);
  const next_steps = [
    ...new Set(checks.filter((c) => c.severity !== 'ok' && c.next).map((c) => c.next as string)),
  ];
  // Do not nag about Side Panel connect on every healthy doctor run — that
  // grant is only required when a page op returns need_host_permission.

  return {
    status,
    checkout_root: checkoutRoot,
    host_js_present: hostJsPresent,
    heartbeat,
    checks,
    next_steps,
  };
}

/** Human-readable hint block for pending/timeout CLI failures. */
export function formatBrowserBridgeReadinessHint(
  report: BrowserBridgeReadinessReport = diagnoseBrowserBridgeReadiness()
): string {
  const lines = [
    `[browser-bridge] readiness=${report.status}`,
    ...report.checks
      .filter((c) => c.severity !== 'ok')
      .map((c) => `- ${c.id}: ${c.summary}${c.next ? ` → ${c.next}` : ''}`),
  ];
  if (report.next_steps.length > 0) {
    lines.push('next:');
    for (const step of report.next_steps) lines.push(`  • ${step}`);
  }
  return lines.join('\n');
}
