/**
 * Slack / iMessage surface readiness (MSG-01, MSG-02).
 *
 * Three questions, one shared `ok | warn | fail` vocabulary (XC-02):
 *   - binding    — are the credentials / local adapter this surface sends through present?
 *   - connection — is the surface runtime enabled, running and answering?
 *   - allowlist  — who is allowed to talk to it, and is that explicit?
 *
 * Pure: fact collection (manifest, supervisor state, health probe, env) lives
 * with the caller (`pnpm surfaces doctor`). Only the Slack / iMessage rows are
 * built here; this is not a port of the browser Side Panel IA.
 */
import {
  buildReadinessReport,
  type OperatorReadinessCheck,
  type OperatorReadinessReport,
} from '@agent/core/contracts/readiness-report';

export type MessagingSurface = 'slack' | 'imessage';

/** Surface-runtime manifest ids that host each messaging surface. */
export const MESSAGING_SURFACE_RUNTIME_IDS: Record<MessagingSurface, string> = {
  slack: 'slack-bridge',
  imessage: 'imessage-bridge',
};

export type SurfaceBindingFacts =
  | {
      kind: 'service_auth';
      valid: boolean;
      missing_secrets: string[];
      setup_hint?: string;
    }
  | {
      kind: 'local_adapter';
      /** `imsg` CLI present, or a valid BlueBubbles server configured. */
      ready: boolean;
      adapter: 'imsg' | 'bluebubbles' | 'none';
      detail: string;
    };

/**
 * Liveness evidence from existing stores (MSG-03b). Both parts are optional: a
 * bridge that never recorded a daemon heartbeat, or never wrote its log, simply
 * has nothing to report — absence is not a failure.
 */
export interface SurfaceActivityFacts {
  /** Daemon heartbeat for the runtime id (`active/shared/runtime/heartbeats/`). */
  heartbeat?: { status: 'healthy' | 'stale' | 'malformed'; age_ms?: number; at?: string };
  /**
   * Last time the bridge wrote to its surface log — every delivered / received
   * message and lifecycle event appends there; no separate delivery ledger exists.
   */
  last_activity_at?: string;
  last_activity_age_ms?: number;
}

export interface SurfaceReadinessFacts {
  surface: MessagingSurface;
  runtime_id: string;
  manifest: { registered: boolean; enabled: boolean };
  binding: SurfaceBindingFacts;
  connection: {
    running: boolean;
    pid?: number;
    health: 'healthy' | 'unhealthy' | 'unknown';
    detail: string;
  };
  allowlist: {
    configured: boolean;
    source: 'common' | 'legacy' | 'default' | 'invalid';
    /** The allowlist contains `*` (everyone). */
    wildcard: boolean;
  };
  /** MSG-03b: heartbeat / last-activity evidence when the stores have it. */
  activity?: SurfaceActivityFacts;
}

/** `5m`, `2h`, `3d` — coarse on purpose; the exact value rides in evidence. */
export function formatAgeMs(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 90) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

function activityEvidence(facts: SurfaceReadinessFacts): Record<string, unknown> {
  const a = facts.activity;
  if (!a) return {};
  return {
    ...(a.heartbeat
      ? {
          heartbeat_status: a.heartbeat.status,
          ...(a.heartbeat.age_ms !== undefined ? { heartbeat_age_ms: a.heartbeat.age_ms } : {}),
          ...(a.heartbeat.at ? { heartbeat_at: a.heartbeat.at } : {}),
        }
      : {}),
    ...(a.last_activity_at
      ? { last_activity_at: a.last_activity_at, last_activity_age_ms: a.last_activity_age_ms }
      : {}),
  };
}

function activitySuffix(facts: SurfaceReadinessFacts): string {
  const a = facts.activity;
  const parts: string[] = [];
  if (a?.heartbeat?.age_ms !== undefined) {
    parts.push(`heartbeat ${formatAgeMs(a.heartbeat.age_ms)} ago`);
  }
  if (a?.last_activity_age_ms !== undefined) {
    parts.push(`last activity ${formatAgeMs(a.last_activity_age_ms)} ago`);
  }
  return parts.length ? ` — ${parts.join(', ')}` : '';
}

function bindingCheck(facts: SurfaceReadinessFacts): OperatorReadinessCheck {
  const enabled = facts.manifest.registered && facts.manifest.enabled;
  // A surface nobody enabled is "not set up yet" (warn); an enabled one that
  // cannot send is broken (fail).
  const missingSeverity = enabled ? 'fail' : 'warn';
  const b = facts.binding;
  if (b.kind === 'service_auth') {
    return b.valid
      ? { id: 'binding', severity: 'ok', summary: `${facts.surface} credentials are bound` }
      : {
          id: 'binding',
          severity: missingSeverity,
          summary:
            `${facts.surface} credentials are not bound` +
            (b.missing_secrets.length ? ` (missing: ${b.missing_secrets.join(', ')})` : ''),
          next: 'pnpm surfaces setup',
          evidence: {
            missing_secrets: b.missing_secrets,
            ...(b.setup_hint ? { hint: b.setup_hint } : {}),
          },
        };
  }
  return b.ready
    ? {
        id: 'binding',
        severity: 'ok',
        summary: `${facts.surface} send adapter ready (${b.adapter})`,
        evidence: { adapter: b.adapter },
      }
    : {
        id: 'binding',
        severity: missingSeverity,
        summary: `${facts.surface} has no usable send adapter (${b.detail})`,
        next: 'install the imsg CLI on macOS or configure BlueBubbles (BLUEBUBBLES_URL / BLUEBUBBLES_PASSWORD)',
        evidence: { adapter: b.adapter, detail: b.detail },
      };
}

function connectionCheck(facts: SurfaceReadinessFacts): OperatorReadinessCheck {
  const id = facts.runtime_id;
  const c = facts.connection;
  if (!facts.manifest.registered) {
    return {
      id: 'connection',
      severity: 'fail',
      summary: `surface runtime "${id}" is not registered in the surface manifest`,
      next: 'pnpm surfaces reconcile',
    };
  }
  if (!facts.manifest.enabled) {
    return {
      id: 'connection',
      severity: 'warn',
      summary: `surface runtime "${id}" is disabled`,
      next: `pnpm surfaces enable --surface ${id}`,
    };
  }
  if (c.health === 'unhealthy') {
    return {
      id: 'connection',
      severity: 'fail',
      summary: `surface runtime "${id}" is ${c.running ? 'running but unhealthy' : 'not answering'} (${c.detail})`,
      next: `pnpm surfaces repair -- --surface ${id}`,
      evidence: { pid: c.pid ?? null, health: c.health, detail: c.detail },
    };
  }
  if (!c.running && c.health !== 'healthy') {
    return {
      id: 'connection',
      severity: 'fail',
      summary: `surface runtime "${id}" is enabled but not running`,
      next: `pnpm surfaces start -- --surface ${id}`,
      evidence: { health: c.health, detail: c.detail },
    };
  }
  const summary =
    `surface runtime "${id}" is ${c.running ? `running (pid ${c.pid ?? '?'})` : 'answering'}` +
    (c.health === 'unknown' ? ' (no health probe configured)' : '') +
    activitySuffix(facts);
  const evidence = { pid: c.pid ?? null, health: c.health, ...activityEvidence(facts) };
  // A running bridge whose own heartbeat has gone stale is alive on paper only.
  if (
    facts.activity?.heartbeat?.status === 'stale' ||
    facts.activity?.heartbeat?.status === 'malformed'
  ) {
    return {
      id: 'connection',
      severity: 'warn',
      summary: `${summary} (heartbeat ${facts.activity.heartbeat.status})`,
      next: `pnpm surfaces repair -- --surface ${id}`,
      evidence,
    };
  }
  return { id: 'connection', severity: 'ok', summary, evidence };
}

function allowlistCheck(facts: SurfaceReadinessFacts): OperatorReadinessCheck {
  const a = facts.allowlist;
  const how = `set KYBERION_SURFACE_ALLOWLISTS='{"${facts.surface}":["<actor id>"]}'`;
  if (a.source === 'invalid') {
    return {
      id: 'allowlist',
      severity: 'fail',
      summary: `${facts.surface} allowlist is configured but unparseable; every actor is denied`,
      next: how,
      evidence: { source: a.source },
    };
  }
  if (!a.configured) {
    return {
      id: 'allowlist',
      severity: 'warn',
      summary: `${facts.surface} has no allowlist; any actor who can reach it is accepted`,
      next: how,
      evidence: { source: a.source },
    };
  }
  if (a.wildcard) {
    return {
      id: 'allowlist',
      severity: 'warn',
      summary: `${facts.surface} allowlist contains "*"; any actor is accepted`,
      next: how,
      evidence: { source: a.source },
    };
  }
  return {
    id: 'allowlist',
    severity: 'ok',
    summary: `${facts.surface} allowlist is explicit (${a.source})`,
    evidence: { source: a.source },
  };
}

/** One surface's readiness: binding + connection + allowlist. */
export function buildSurfaceReadinessReport(facts: SurfaceReadinessFacts): OperatorReadinessReport {
  return buildReadinessReport(
    [bindingCheck(facts), connectionCheck(facts), allowlistCheck(facts)],
    {
      surface: facts.surface,
      runtime_id: facts.runtime_id,
    }
  );
}

export interface SurfacesDoctorReport extends OperatorReadinessReport {
  surfaces: Record<string, OperatorReadinessReport>;
}

/** Roll per-surface reports into one report; check ids are prefixed with the surface. */
export function buildSurfacesDoctorReport(
  reports: Record<string, OperatorReadinessReport>
): SurfacesDoctorReport {
  const checks: OperatorReadinessCheck[] = Object.entries(reports).flatMap(([surface, report]) =>
    report.checks.map((check) => ({ ...check, id: `${surface}.${check.id}` }))
  );
  return { ...buildReadinessReport(checks), surfaces: reports } as SurfacesDoctorReport;
}

const SYMBOL = { ok: 'ok  ', warn: 'warn', fail: 'FAIL' } as const;

export function formatSurfacesDoctorReport(report: SurfacesDoctorReport): string {
  const lines = [`surfaces doctor: ${report.status}`];
  for (const [surface, sub] of Object.entries(report.surfaces)) {
    lines.push(`${surface}: ${sub.status}`);
    for (const check of sub.checks) {
      lines.push(`  [${SYMBOL[check.severity]}] ${check.id}: ${check.summary}`);
    }
  }
  if (report.next_steps.length > 0) {
    lines.push('next:');
    for (const step of report.next_steps) lines.push(`  ${step}`);
  }
  return lines.join('\n');
}
