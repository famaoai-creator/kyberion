/**
 * `pnpm kyberion permissions status [--json]`
 * `pnpm kyberion permissions warmup [--only microphone,camera,screen_recording] [--json]`
 * `pnpm kyberion permissions doctor [--json]`
 * `pnpm kyberion permissions login-lease spawn --application <name> [--ttl-sec N] [--json]`
 * `pnpm kyberion permissions login-lease release <DLL-...> [--json]`
 *
 * login-lease (DESK-04) makes the nested desktop login role operable: a `DLL-…`
 * lease is authority only (no secret). The returned `lease_id` is passed as
 * `login_lease_id` on a desktop `computer_interaction` login step; without a live
 * lease for the focused app that step types nothing.
 *
 * speak-lease (MEET-04) does the same for the meeting `MSL-…` speak lease:
 * `permissions speak-lease spawn --mission <MSN-...>` / `release <MSL-...>`.
 *
 * doctor (DESK-05) projects the probe onto the shared readiness report
 * (ok|warn|fail); a denied desktop-control grant is a `fail` and exits 1. Its
 * evidence carries the same `resume_check` a TCC pause re-probes.
 *
 * status only probes (never prompts). warmup explicitly asks macOS for the
 * capture permissions that are still undetermined, for the terminal host app
 * this command runs in. The default warmup scope is the microphone (the
 * meeting pain point); camera / screen_recording are opt-in via --only.
 * The System Settings pane is returned for denied kinds, never opened.
 */
import {
  buildReadinessReport,
  readinessExitCode,
  type OperatorReadinessCheck,
  type OperatorReadinessReport,
} from '@agent/core/contracts/readiness-report';
import { probeMacOSNativeAutomation } from '@agent/core/macos-native-automation';
import {
  DEFAULT_PERMISSION_WARMUP_KINDS,
  DESKTOP_CONTROL_SETTINGS_PANE,
  macosPermissionResumeCheck,
  PERMISSION_SETTINGS_PANE,
  PERMISSION_WARMUP_KINDS,
  warmupMacOSPermissions,
  type PermissionWarmupKind,
  type PermissionWarmupResult,
} from '@agent/core/macos-permission-warmup';
import { ScriptExitError } from '../lib/harness.js';

export const PERMISSIONS_USAGE = `Usage: pnpm kyberion permissions <status|warmup|doctor|login-lease|speak-lease> [options]

  status [--json]                 Show capture and desktop-control permissions (never prompts)
  doctor [--json]                 Readiness report (ok|warn|fail) for desktop-control and capture
                                  permissions; exits 1 when a required grant is denied
  warmup [--only <kinds>] [--json]
                                  Ask macOS for permissions that are still undetermined.
                                  <kinds>: comma list of ${PERMISSION_WARMUP_KINDS.join(' / ')}
                                  (default: microphone). Denied microphone/camera are not
                                  re-requested; the System Settings pane to enable them is
                                  printed instead (screen recording always needs that pane).

  login-lease spawn --application <name> [--ttl-sec N] [--json]
                                  Open a desktop login role lease for one application
                                  (default ttl 5 min). Pass the printed lease_id as
                                  login_lease_id on the desktop login step.
  login-lease release <DLL-...> [--json]
                                  Revoke a lease; exits 1 when it does not exist.
  speak-lease spawn --mission <MSN-...> [--ttl-sec N] [--json]
                                  Open the single meeting-speak lease for a mission
                                  (default ttl 15 min); only a live lease may call the
                                  meeting speak action (planner / listener are refused).
  speak-lease release <MSL-...> [--json]
                                  Release a speak lease; exits 1 when unknown / released.

macOS grants belong to the terminal app running this command (host app).`;

/**
 * Role-lease operations behind `login-lease` (DESK-04, desktop `DLL-…`) and
 * `speak-lease` (MEET-04, meeting `MSL-…`). A lease is authority only — no secret.
 */
export interface RoleLeaseOps {
  spawn(input: { subject: string; ttl_ms?: number }): {
    lease_id: string;
    subject: string;
    expires_at: string;
  };
  release(leaseId: string): boolean;
}

export interface PermissionsDeps {
  probe: typeof probeMacOSNativeAutomation;
  warmup: typeof warmupMacOSPermissions;
  loginLease?: RoleLeaseOps;
  speakLease?: RoleLeaseOps;
  /**
   * Clear Concierge `desktop-tcc-*` gates for permissions the probe now
   * reports as granted. Injected in tests; production loads the system-actuator
   * helper so the doctor CTA also retires the banner (P1-2).
   */
  clearGrantedDesktopTccGates?: (probe: typeof probeMacOSNativeAutomation) => string[];
}
const defaultDeps: PermissionsDeps = {
  probe: probeMacOSNativeAutomation,
  warmup: warmupMacOSPermissions,
};

interface RoleLeaseSpec {
  command: 'login-lease' | 'speak-lease';
  /** Flag naming what the lease is for. */
  subjectFlag: '--application' | '--mission';
  subjectLabel: string;
  idLabel: string;
  noun: string;
  next: (leaseId: string) => string;
  ops: (deps: PermissionsDeps) => Promise<RoleLeaseOps>;
}

const LOGIN_LEASE_SPEC: RoleLeaseSpec = {
  command: 'login-lease',
  subjectFlag: '--application',
  subjectLabel: 'application',
  idLabel: 'DLL',
  noun: 'login lease',
  next: (id) => `pass login_lease_id=${id} on the desktop login step`,
  ops: async (deps) => {
    if (deps.loginLease) return deps.loginLease;
    const lease = await import('../../libs/actuators/system-actuator/src/desktop-login-lease.js');
    return {
      spawn: ({ subject, ttl_ms }) => {
        const created = lease.spawnDesktopLoginLease({
          application: subject,
          ...(ttl_ms ? { ttl_ms } : {}),
        });
        return {
          lease_id: created.lease_id,
          subject: created.application,
          expires_at: created.expires_at,
        };
      },
      release: lease.releaseDesktopLoginLease,
    };
  },
};

const SPEAK_LEASE_SPEC: RoleLeaseSpec = {
  command: 'speak-lease',
  subjectFlag: '--mission',
  subjectLabel: 'mission',
  idLabel: 'MSL',
  noun: 'speak lease',
  next: (id) => `pass speak_lease_id=${id} on the meeting-actuator speak action`,
  ops: async (deps) => {
    if (deps.speakLease) return deps.speakLease;
    const lease = await import('../../libs/actuators/meeting-actuator/src/meeting-speak-lease.js');
    return {
      spawn: ({ subject, ttl_ms }) => {
        const created = lease.spawnMeetingSpeakLease({
          mission_id: subject,
          ...(ttl_ms ? { ttl_ms } : {}),
        });
        return {
          lease_id: created.lease_id,
          subject: created.mission_id,
          expires_at: created.expires_at,
        };
      },
      release: (leaseId) => lease.releaseMeetingSpeakLease(leaseId),
    };
  },
};

async function runRoleLeaseCommand(
  spec: RoleLeaseSpec,
  args: string[],
  print: (text: string) => void,
  deps: PermissionsDeps
): Promise<void> {
  const [action, ...rest] = args;
  const json = rest.includes('--json');
  const value = (flag: string): string | undefined => {
    const index = rest.indexOf(flag);
    return index >= 0 ? rest[index + 1] : undefined;
  };
  const valueFlags = [spec.subjectFlag, '--ttl-sec'];
  const unknown = rest.filter(
    (arg, index) =>
      arg.startsWith('--') &&
      arg !== '--json' &&
      !valueFlags.includes(arg) &&
      !(index > 0 && valueFlags.includes(rest[index - 1] as string))
  );
  if (unknown.length > 0) {
    throw new ScriptExitError(1, `Unknown option: ${unknown[0]}\n\n${PERMISSIONS_USAGE}`);
  }
  const ops = await spec.ops(deps);
  if (action === 'spawn') {
    const subject = value(spec.subjectFlag);
    if (!subject || subject.startsWith('--')) {
      throw new ScriptExitError(
        1,
        `${spec.command} spawn requires ${spec.subjectFlag} <${spec.subjectLabel}>\n\n${PERMISSIONS_USAGE}`
      );
    }
    const ttlRaw = value('--ttl-sec');
    const ttlSec = ttlRaw === undefined ? undefined : Number(ttlRaw);
    if (ttlSec !== undefined && (!Number.isFinite(ttlSec) || ttlSec <= 0)) {
      throw new ScriptExitError(1, '--ttl-sec must be a positive number');
    }
    let lease: ReturnType<RoleLeaseOps['spawn']>;
    try {
      lease = ops.spawn({
        subject,
        ...(ttlSec !== undefined ? { ttl_ms: Math.round(ttlSec * 1000) } : {}),
      });
    } catch (error) {
      throw new ScriptExitError(1, (error as Error).message);
    }
    const view = {
      lease_id: lease.lease_id,
      [spec.subjectLabel]: lease.subject,
      expires_at: lease.expires_at,
      next: `${spec.next(lease.lease_id)}; release with: pnpm kyberion permissions ${spec.command} release ${lease.lease_id}`,
    };
    print(
      json
        ? JSON.stringify(view, null, 2)
        : `${spec.noun} ${view.lease_id} for ${lease.subject} (expires ${view.expires_at})\n${view.next}`
    );
    return;
  }
  if (action === 'release') {
    const leaseId = rest[0];
    if (!leaseId || leaseId.startsWith('--')) {
      throw new ScriptExitError(
        1,
        `${spec.command} release requires <${spec.idLabel}-...>\n\n${PERMISSIONS_USAGE}`
      );
    }
    let released: boolean;
    try {
      released = ops.release(leaseId);
    } catch (error) {
      throw new ScriptExitError(1, (error as Error).message);
    }
    if (!released) throw new ScriptExitError(1, `${spec.noun} ${leaseId} not found`);
    print(
      json
        ? JSON.stringify({ lease_id: leaseId, released: true })
        : `${spec.noun} ${leaseId} released`
    );
    return;
  }
  throw new ScriptExitError(
    1,
    `Unknown ${spec.command} action: ${action ?? ''}\n\n${PERMISSIONS_USAGE}`
  );
}

function parseKinds(value: string): PermissionWarmupKind[] {
  const kinds = value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  const invalid = kinds.filter((kind) => !PERMISSION_WARMUP_KINDS.includes(kind as never));
  if (kinds.length === 0 || invalid.length > 0)
    throw new ScriptExitError(
      1,
      `Unknown permission kind: ${invalid.join(', ') || '(empty)'}. Use ${PERMISSION_WARMUP_KINDS.join(', ')}.`
    );
  return kinds as PermissionWarmupKind[];
}

function table(rows: string[][]): string {
  return rows.map((row) => `| ${row.join(' | ')} |`).join('\n');
}

export function renderPermissionsStatus(
  probe: ReturnType<typeof probeMacOSNativeAutomation>,
  json: boolean
): string {
  const kinds = {
    microphone: probe.microphone ?? 'unknown',
    camera: probe.camera ?? 'unknown',
    screen_recording: probe.screen_recording,
    accessibility: probe.accessibility,
    system_events_automation: probe.automation,
  };
  if (json)
    return JSON.stringify(
      {
        host_app: probe.host_app ?? null,
        permissions: kinds,
        ...(probe.reason ? { reason: probe.reason } : {}),
      },
      null,
      2
    );
  const lines = [
    '# OS permissions',
    '',
    `- host app: ${probe.host_app ?? '(unknown)'}`,
    '',
    table([
      ['kind', 'state'],
      ['---', '---'],
      ...Object.entries(kinds).map(([kind, status]) => [kind, status]),
    ]),
  ];
  if (probe.reason) lines.push('', `> [permissions] ${probe.reason}`);
  if (kinds.accessibility === 'denied') {
    lines.push(
      '',
      '> [permissions] Enable the host app in System Settings > Privacy & Security > Accessibility to list windows or inspect documents.'
    );
  }
  if (kinds.screen_recording === 'denied') {
    lines.push(
      '',
      '> [permissions] Enable Screen Recording for the host app in System Settings to capture a window.'
    );
  }
  if (Object.values(kinds).includes('not_determined'))
    lines.push(
      '',
      '> [permissions] run `pnpm kyberion permissions warmup` to request undetermined permissions'
    );
  return lines.join('\n');
}

export function renderPermissionsWarmup(result: PermissionWarmupResult, json: boolean): string {
  if (json) return JSON.stringify(result, null, 2);
  if (!result.supported)
    return `# OS permission warm-up\n\n> [permissions] not supported on this platform (${result.reason})`;
  const entries = Object.entries(result.results);
  const lines = [
    '# OS permission warm-up',
    '',
    table([
      ['kind', 'before', 'after'],
      ['---', '---', '---'],
      ...entries.map(([kind, r]) => [kind, r?.before ?? '', r?.after ?? '']),
    ]),
  ];
  if (result.host_app) lines.splice(1, 0, '', `- host app: ${result.host_app}`);
  for (const [kind, r] of entries) {
    if (r?.after === 'restricted')
      lines.push(
        '',
        `> [permissions] ${kind} is restricted by a device policy (MDM / Screen Time). Ask the device administrator.`
      );
    if (r?.error) lines.push('', `> [permissions] ${kind} warm-up failed: ${r.error}`);
    if (r?.remedy)
      lines.push(
        '',
        `> [permissions] ${kind} is not granted. Enable the host app in System Settings, then restart it: ${r.remedy}`
      );
  }
  if (result.reason === 'host_app_unknown')
    lines.push(
      '',
      '> [permissions] warm-up must run from a terminal app (Terminal, iTerm, an IDE); the host app could not be identified'
    );
  else if (result.reason) lines.push('', `> [permissions] warm-up failed: ${result.reason}`);
  return lines.join('\n');
}

type DoctorProbe = ReturnType<typeof probeMacOSNativeAutomation>;
type DoctorState = NonNullable<DoctorProbe['microphone']>;

interface DoctorKind {
  id: string;
  label: string;
  state: DoctorState;
  /** Severity when the grant is denied: desktop control needs it, capture kinds are opt-in. */
  denied: 'fail' | 'warn';
  pane: string;
  /** Present for desktop-control grants that back a TCC human-actuation pause. */
  resumeKey?: keyof typeof DESKTOP_CONTROL_SETTINGS_PANE;
}

export interface PermissionsDoctorReport extends OperatorReadinessReport {
  host_app: string | null;
  permissions: Record<string, string>;
}

/** Project the OS permission probe onto the shared readiness report (DESK-05). */
export function buildPermissionsDoctorReport(probe: DoctorProbe): PermissionsDoctorReport {
  const checks: OperatorReadinessCheck[] = [];
  const host = probe.host_app ?? '(unknown host app)';
  const kinds: DoctorKind[] = [
    {
      id: 'accessibility',
      label: 'Accessibility',
      state: probe.accessibility,
      denied: 'fail',
      pane: DESKTOP_CONTROL_SETTINGS_PANE.accessibility,
      resumeKey: 'accessibility',
    },
    {
      id: 'screen_recording',
      label: 'Screen Recording',
      state: probe.screen_recording,
      denied: 'fail',
      pane: DESKTOP_CONTROL_SETTINGS_PANE.screen_recording,
      resumeKey: 'screen_recording',
    },
    {
      id: 'system_events_automation',
      label: 'System Events automation',
      state: probe.automation,
      denied: 'warn',
      pane: DESKTOP_CONTROL_SETTINGS_PANE.automation,
      resumeKey: 'automation',
    },
    {
      id: 'microphone',
      label: 'Microphone',
      state: probe.microphone ?? 'unknown',
      denied: 'warn',
      pane: PERMISSION_SETTINGS_PANE.microphone,
    },
    {
      id: 'camera',
      label: 'Camera',
      state: probe.camera ?? 'unknown',
      denied: 'warn',
      pane: PERMISSION_SETTINGS_PANE.camera,
    },
  ];

  if (!probe.available && probe.reason && probe.reason !== 'macos_only_capability') {
    checks.push({
      id: 'native_probe',
      severity: 'fail',
      summary: `macOS permission probe failed (${probe.reason})`,
      next: 'Run `pnpm kyberion doctor` and make sure the Xcode command line tools (swiftc) are installed, then re-run `pnpm kyberion permissions doctor`.',
      evidence: { reason: probe.reason },
    });
  }

  for (const kind of kinds) {
    const evidence: Record<string, unknown> = {
      state: kind.state,
      host_app: probe.host_app ?? null,
      ...(kind.resumeKey ? { resume_check: macosPermissionResumeCheck(kind.resumeKey) } : {}),
    };
    if (kind.state === 'granted') {
      checks.push({ id: kind.id, severity: 'ok', summary: `${kind.label} granted`, evidence });
    } else if (kind.state === 'denied' || kind.state === 'restricted') {
      checks.push({
        id: kind.id,
        severity: kind.state === 'restricted' ? 'warn' : kind.denied,
        summary: `${kind.label} ${kind.state} for ${host}`,
        next:
          kind.state === 'restricted'
            ? `${kind.label} is restricted by a device policy (MDM / Screen Time); ask the device administrator.`
            : `Enable ${host} for ${kind.label} in System Settings (${kind.pane}), restart the host app, then re-run \`pnpm kyberion permissions doctor\`.`,
        evidence: { ...evidence, settings_pane: kind.pane },
      });
    } else if (kind.state === 'unsupported') {
      checks.push({
        id: kind.id,
        severity: 'warn',
        summary: `${kind.label} is not supported on this platform`,
        evidence,
      });
    } else {
      // not_determined / unknown: nothing has been denied, but nothing is proven either.
      checks.push({
        id: kind.id,
        severity: 'warn',
        summary: `${kind.label} state is ${kind.state}`,
        next:
          kind.state === 'not_determined'
            ? 'Run `pnpm kyberion permissions warmup --only microphone,camera,screen_recording` to request undetermined grants.'
            : `Re-run \`pnpm kyberion permissions status\` from ${host} to confirm ${kind.label}.`,
        evidence,
      });
    }
  }

  return buildReadinessReport(checks, {
    host_app: probe.host_app ?? null,
    permissions: Object.fromEntries(kinds.map((kind) => [kind.id, kind.state])),
  }) as PermissionsDoctorReport;
}

export function renderPermissionsDoctor(report: PermissionsDoctorReport, json: boolean): string {
  if (json) return JSON.stringify(report, null, 2);
  const lines = [
    '# OS permissions doctor',
    '',
    `- status: ${report.status}`,
    `- host app: ${report.host_app ?? '(unknown)'}`,
    '',
    table([
      ['check', 'severity', 'summary'],
      ['---', '---', '---'],
      ...report.checks.map((check) => [check.id, check.severity, check.summary]),
    ]),
  ];
  if (report.next_steps.length > 0) {
    lines.push('', 'Next:', ...report.next_steps.map((step) => `- ${step}`));
  }
  return lines.join('\n');
}

export async function runPermissionsCommand(
  argv: string[],
  print: (text: string) => void,
  deps: PermissionsDeps = defaultDeps
): Promise<void> {
  const [sub, ...rest] = argv;
  if (!sub || sub === '--help' || sub === '-h') {
    print(PERMISSIONS_USAGE);
    return;
  }
  if (sub === 'login-lease' || sub === 'speak-lease') {
    await runRoleLeaseCommand(
      sub === 'login-lease' ? LOGIN_LEASE_SPEC : SPEAK_LEASE_SPEC,
      rest,
      print,
      deps
    );
    return;
  }
  let json = false;
  let only: PermissionWarmupKind[] = [...DEFAULT_PERMISSION_WARMUP_KINDS];
  for (let index = 0; index < rest.length; index += 1) {
    const value = rest[index];
    if (value === '--json') json = true;
    else if (value === '--verbose') continue;
    else if (value === '--only' && sub === 'warmup') {
      const next = rest[index + 1];
      if (next === undefined) throw new ScriptExitError(1, '--only requires a value');
      only = parseKinds(next);
      index += 1;
    } else throw new ScriptExitError(1, `Unknown option: ${value}\n\n${PERMISSIONS_USAGE}`);
  }
  if (sub === 'status') print(renderPermissionsStatus(deps.probe(), json));
  else if (sub === 'doctor') {
    const probeResult = deps.probe();
    // Doctor is the TCC pause CTA — retire banners for grants the probe now sees.
    try {
      const clear =
        deps.clearGrantedDesktopTccGates ??
        (await import('../../libs/actuators/system-actuator/src/system-computer-outcome.js'))
          .clearGrantedDesktopTccGates;
      clear(() => probeResult);
    } catch {
      // Advisory ledger only; never block the readiness report.
    }
    const report = buildPermissionsDoctorReport(probeResult);
    print(renderPermissionsDoctor(report, json));
    const exitCode = readinessExitCode(report.status);
    if (exitCode !== 0) throw new ScriptExitError(exitCode, '', true);
  } else if (sub === 'warmup') print(renderPermissionsWarmup(deps.warmup(only), json));
  else throw new ScriptExitError(1, `Unknown permissions command: ${sub}\n\n${PERMISSIONS_USAGE}`);
}

export { PERMISSION_SETTINGS_PANE };
